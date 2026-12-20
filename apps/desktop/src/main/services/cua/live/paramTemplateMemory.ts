/**
 * Live Voice Adapter for Parameterized CUA Muscle Memory.
 *
 * Bridges `cuaMuscleMemory`'s fail-closed parameterized templates (`"search {slot0}"`,
 * `"find the {slot0} channel"`, etc.) with `LiveControlSession` and `ScreenControlLook`.
 *
 * Two-tier lookup:
 *   - Mode 1 (Local regex): ~0.02 ms, $0 API, deterministic slot extraction.
 *   - Mode 2 (Optional Gemini Decision 2 semantic): ONLY when `apiKey` is present
 *     and Mode 1 misses; strictly single-slot (`slotCount === 1`), gated by both
 *     choice confidence and `safe_replay` probability, and fails closed if slot
 *     extraction or live AX fingerprint verification fails.
 *
 * Invariants:
 *   - Never stores literal typed values or secrets (delegated to `cuaMuscleMemory`).
 *   - Every planned step is verified against live AX elements via `matchParameterizedStep`.
 *   - AX drift / ambiguity / unexpected modal / sensitive target increments misses
 *     and auto-prunes after 3 consecutive misses.
 */
import type {
  CuaLiveElement,
  CuaParameterizedOutcomeResult,
  CuaParameterizedStep,
  CuaParameterizedStepInput,
  CuaRecordParameterizedResult,
} from "../../../../shared/types/cuaMuscleMemory";
import {
  SCREEN_CONTROL_MODIFIERS,
  type ScreenControlBatchStep,
  type ScreenControlLook,
  type ScreenControlModifier,
  type ScreenControlTarget,
} from "../../../../shared/types/cuaScreenControl";
import {
  fingerprintElement,
  isDestructiveGoalText,
  isPasswordOrSecretGoalText,
  listParameterizedTemplates,
  lookupParameterizedFlow,
  matchParameterizedStep,
  recordParameterizedFlow,
  recordParameterizedOutcome,
  stripGoalConversationalChrome,
} from "../muscleMemory/cuaMuscleMemory";
import {
  GEMINI_DECISION_ENDPOINT,
  GEMINI_DECISION_MODEL,
  extractChoice,
  extractNoul,
  parseDecisionsPayload,
  type DecisionFetchLike,
} from "./geminiDecisionClient";

const LIVE_SURFACE = "own_screen" as const;
const SEMANTIC_MIN_CONFIDENCE = 0.78;
const SEMANTIC_MIN_SAFE_PROB = 0.78;
const DEFAULT_SEMANTIC_TIMEOUT_MS = 2_000;
const MAX_SEMANTIC_SLOT_CHARS = 80;
const DIALOG_ROLE_RE = /^(?:dialog|alertdialog|systemdialog|sheet|alert)$/;
const MODIFIER_SET: ReadonlySet<string> = new Set<string>(SCREEN_CONTROL_MODIFIERS);

const SEMANTIC_VERB_PREFIX_RE =
  /^(?:search(?:\s+for)?|find(?:\s+the)?|look\s+up|pull\s+up|bring\s+up|open(?:\s+up)?|go\s+to|jump\s+to|switch\s+to|navigate\s+to|play|show(?:\s+me)?|check(?:\s+on)?|filter(?:\s+by)?)\s+/iu;
const SEMANTIC_NOUN_SUFFIX_RE = /\s+(?:channel|chat|conversation|thread|song|track|album|artist|playlist|tab|page|site|website|mail|inbox|folder|project|doc|document)$/iu;

/**
 * Accepts both `ScreenControlElement` from `ScreenControlLook` and richer
 * `CuaLiveElement` AX snapshots (with `id`, `subrole`, `password`, `title`, etc.).
 */
export type LiveTemplateElement = CuaLiveElement & {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
};

export type LiveTemplateInputStep =
  | {
      op: "click";
      target?: ScreenControlTarget;
      elId?: string;
      button?: "left" | "right";
      count?: number;
    }
  | { op: "type"; text: string }
  | { op: "press"; key: string; modifiers?: readonly ScreenControlModifier[] };

export type LearnFromLiveRunInput = {
  appScope: string;
  goal: string;
  steps: readonly LiveTemplateInputStep[];
  look?: Pick<ScreenControlLook, "elements"> | null;
  /** Optional direct live element list when the caller holds richer AX metadata than `ScreenControlLook`. */
  liveElements?: readonly LiveTemplateElement[];
  /** Open dialogs at the time of the run; auto-detected from `liveElements` when omitted. */
  dialogs?: readonly string[];
};

export type LivePlannedStep =
  | { op: "click"; refIndex: number; element: LiveTemplateElement; label: string }
  | { op: "type"; text: string; slotRef: string }
  | { op: "press"; key: string; modifiers: ScreenControlModifier[] };

export type TryMatchLiveTemplateInput = {
  appScope: string;
  goal: string;
  liveElements: readonly LiveTemplateElement[];
  /** Open dialogs on screen; auto-detected from `liveElements` when omitted. */
  dialogs?: readonly string[];
  /** Optional Gemini Decision 2 API key enabling Mode 2 single-slot semantic fallback when local regex misses. */
  apiKey?: string;
  /** Optional fetch implementation override for deterministic testing. */
  fetchImpl?: DecisionFetchLike;
  signal?: AbortSignal;
  /** Timeout for Mode 2 semantic call in milliseconds (default 2000 ms). */
  semanticTimeoutMs?: number;
};

export type LiveTemplateMatchResult =
  | {
      matched: true;
      mode: "local" | "decision2_semantic";
      templateId: string;
      pattern: string;
      slots: Record<string, string>;
      plan: LivePlannedStep[];
      confidence?: number;
      ms: number;
    }
  | {
      matched: false;
      reason: string;
      templateId?: string;
      pruned?: boolean;
      ms: number;
    };

function normalizeRoleToken(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.slice(0, 60).replace(/^AX(?=[A-Z])/, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toLiveCuaElements(elements: readonly LiveTemplateElement[]): CuaLiveElement[] {
  return elements.map((el, index) => {
    const hasCenterBox =
      !el.frame
      && !el.bounds
      && typeof el.x === "number"
      && typeof el.y === "number"
      && typeof el.width === "number"
      && typeof el.height === "number"
      && el.width > 0
      && el.height > 0;
    return {
      ...el,
      ref: el.ref ?? el.id ?? el.handle ?? String(index),
      ...(hasCenterBox
        ? {
            frame: {
              x: el.x! - el.width! / 2,
              y: el.y! - el.height! / 2,
              width: el.width!,
              height: el.height!,
            },
          }
        : {}),
    };
  });
}

function extractLiveDialogs(elements: readonly CuaLiveElement[]): string[] {
  const dialogs: string[] = [];
  for (const el of elements) {
    const role = normalizeRoleToken(el.role || el.elementType || el.tagName);
    const subrole = normalizeRoleToken(el.subrole);
    if (DIALOG_ROLE_RE.test(role) || (role === "window" && DIALOG_ROLE_RE.test(subrole))) {
      const name = [el.title, el.label, el.ariaLabel].find((v) => typeof v === "string" && v.trim())?.trim() ?? "";
      dialogs.push(name);
    }
  }
  return dialogs;
}

function elementDisplayLabel(el: LiveTemplateElement): string {
  return [el.title, el.label, el.ariaLabel, el.text].find((v) => typeof v === "string" && v.trim())?.trim() ?? "";
}

function resolveClickElementIndex(
  step: Extract<LiveTemplateInputStep, { op: "click" }>,
  elements: readonly LiveTemplateElement[],
): number {
  if (typeof step.elId === "string" && step.elId.trim()) {
    const needle = step.elId.trim();
    const matches: number[] = [];
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      if (el.id === needle || el.ref === needle || el.handle === needle) matches.push(i);
    }
    return matches.length === 1 ? matches[0]! : -1;
  }

  const { target } = step;
  if (!target) return -1;

  if ("ref" in target) {
    return Number.isInteger(target.ref) && target.ref >= 0 && target.ref < elements.length ? target.ref : -1;
  }

  if ("text" in target) {
    const needle = target.text.trim().toLowerCase();
    if (!needle) return -1;
    const matches: number[] = [];
    for (let i = 0; i < elements.length; i += 1) {
      if (elementDisplayLabel(elements[i]!).toLowerCase() === needle) matches.push(i);
    }
    return matches.length === 1 ? matches[0]! : -1;
  }

  if ("x" in target && "y" in target) {
    let bestIndex = -1;
    let bestArea = Infinity;
    let tied = false;
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      let inside = false;
      let area = Infinity;
      if (
        typeof el.x === "number"
        && typeof el.y === "number"
        && typeof el.width === "number"
        && typeof el.height === "number"
        && el.width > 0
        && el.height > 0
      ) {
        inside = Math.abs(target.x - el.x) <= el.width / 2 && Math.abs(target.y - el.y) <= el.height / 2;
        area = el.width * el.height;
      } else {
        const box = el.frame ?? el.bounds;
        if (box && box.width > 0 && box.height > 0) {
          inside =
            target.x >= box.x
            && target.x <= box.x + box.width
            && target.y >= box.y
            && target.y <= box.y + box.height;
          area = box.width * box.height;
        }
      }
      if (!inside) continue;
      if (area < bestArea) {
        bestArea = area;
        bestIndex = i;
        tied = false;
      } else if (area === bestArea) {
        tied = true;
      }
    }
    return tied ? -1 : bestIndex;
  }

  return -1;
}

function formatPressKey(key: string, modifiers?: readonly ScreenControlModifier[]): string | null {
  const cleanKey = key.trim();
  if (!cleanKey) return null;
  if (!modifiers || modifiers.length === 0) return cleanKey;
  const cleanMods: string[] = [];
  for (const mod of modifiers) {
    if (!MODIFIER_SET.has(mod)) return null;
    if (!cleanMods.includes(mod)) cleanMods.push(mod);
  }
  return `${cleanMods.join("+")}+${cleanKey}`;
}

function parsePressKey(storedKey: string): { key: string; modifiers: ScreenControlModifier[] } | null {
  const parts = storedKey.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const key = parts[parts.length - 1]!;
  const modifiers: ScreenControlModifier[] = [];
  for (const rawMod of parts.slice(0, -1)) {
    const lower = rawMod.toLowerCase();
    const mapped: ScreenControlModifier | null =
      lower === "cmd" || lower === "command" || lower === "meta" ? "cmd"
        : lower === "shift" ? "shift"
          : lower === "opt" || lower === "option" || lower === "alt" ? "option"
            : lower === "ctrl" || lower === "control" ? "control"
              : null;
    if (!mapped) return null;
    if (!modifiers.includes(mapped)) modifiers.push(mapped);
  }
  return { key, modifiers };
}

function extractSingleSemanticSlot(cleanGoal: string, appScope: string): string | null {
  let stripped = cleanGoal;
  const cleanApp = appScope.trim();
  if (cleanApp) {
    stripped = stripped.replace(new RegExp(`\\s*\\b(?:in|on|inside|within)\\s+${escapeRegex(cleanApp)}\\b`, "giu"), "");
  }
  const afterVerb = stripped.replace(SEMANTIC_VERB_PREFIX_RE, "");
  // Fail closed if the utterance had neither a recognized action phrasing nor app scope stripped:
  // prevents pure questions or ungrounded statements from being mis-extracted as a slot.
  if (afterVerb === stripped) return null;
  stripped = afterVerb.replace(SEMANTIC_NOUN_SUFFIX_RE, "").replace(/\s+/g, " ").trim();
  if (
    !stripped
    || stripped.length > MAX_SEMANTIC_SLOT_CHARS
    || stripped.length >= cleanGoal.length
    || isDestructiveGoalText(stripped)
    || isPasswordOrSecretGoalText(stripped)
  ) {
    return null;
  }
  return stripped;
}

/**
 * Extracts AX fingerprints + `{slot0}` parameters from a successful System-2 run
 * and persists a generalized template via `recordParameterizedFlow({ surface: "own_screen", ... })`.
 */
export function learnFromLiveRun(input: LearnFromLiveRunInput): CuaRecordParameterizedResult {
  const appScope = input.appScope.trim();
  if (!appScope || !Array.isArray(input.steps) || input.steps.length === 0) {
    return { recorded: false, reason: "invalid_flow" };
  }

  const rawElements = input.liveElements ?? input.look?.elements ?? [];
  const cuaElements = toLiveCuaElements(rawElements);
  const dialogs = input.dialogs ?? extractLiveDialogs(cuaElements);

  const typed: string[] = [];
  for (const step of input.steps) {
    if (step.op === "type") {
      const value = typeof step.text === "string" ? step.text.trim() : "";
      if (!value) return { recorded: false, reason: "invalid_flow" };
      typed.push(value);
    }
  }

  const flowSteps: CuaParameterizedStepInput[] = [];
  let lastClickedElement: CuaLiveElement | null = null;

  for (const step of input.steps) {
    if (step.op === "click") {
      if (step.button === "right" || (step.count != null && step.count !== 1)) {
        return { recorded: false, reason: "invalid_flow" };
      }
      const idx = resolveClickElementIndex(step, rawElements);
      if (idx < 0) return { recorded: false, reason: "unidentifiable_target" };
      const targetEl = cuaElements[idx]!;
      const fp = fingerprintElement("click", targetEl, cuaElements, {
        surface: LIVE_SURFACE,
        dialogs,
        typed,
      });
      if (!fp.ok) return { recorded: false, reason: fp.reason };
      flowSteps.push({ action: "click", target: fp.fingerprint, risky: 0 });
      lastClickedElement = targetEl;
    } else if (step.op === "type") {
      if (!lastClickedElement) return { recorded: false, reason: "unidentifiable_target" };
      const fp = fingerprintElement("fill", lastClickedElement, cuaElements, {
        surface: LIVE_SURFACE,
        dialogs,
        typed,
      });
      if (!fp.ok) return { recorded: false, reason: fp.reason };
      flowSteps.push({ action: "fill", target: fp.fingerprint, risky: 0 });
    } else if (step.op === "press") {
      const key = formatPressKey(step.key, step.modifiers);
      if (!key) return { recorded: false, reason: "invalid_flow" };
      flowSteps.push({ action: "press", target: {}, key, risky: 0 });
    } else {
      return { recorded: false, reason: "invalid_flow" };
    }
  }

  return recordParameterizedFlow({
    surface: LIVE_SURFACE,
    scopeKey: appScope,
    goal: input.goal,
    typed,
    steps: flowSteps,
  });
}

function verifyAndBuildLivePlan(opts: {
  templateId: string;
  steps: readonly CuaParameterizedStep[];
  slots: Readonly<Record<string, string>>;
  liveElements: readonly LiveTemplateElement[];
  dialogs?: readonly string[];
}): { ok: true; plan: LivePlannedStep[] } | { ok: false; reason: string; pruned: boolean } {
  const cuaElements = toLiveCuaElements(opts.liveElements);
  const dialogs = opts.dialogs ?? extractLiveDialogs(cuaElements);
  const plan: LivePlannedStep[] = [];

  for (const step of opts.steps) {
    const matched = matchParameterizedStep(step, cuaElements, {
      surface: LIVE_SURFACE,
      dialogs,
      slots: opts.slots,
    });
    if (!matched.matched) {
      const shouldStrike = matched.reason !== "incomplete_tree" && matched.reason !== "dialogs_unknown";
      const outcome = shouldStrike
        ? recordParameterizedOutcome({ templateId: opts.templateId, outcome: "miss" })
        : { pruned: false, misses: 0 };
      return { ok: false, reason: matched.reason, pruned: outcome.pruned };
    }

    if (step.action === "click") {
      const refIndex = matched.element ? cuaElements.indexOf(matched.element) : -1;
      if (refIndex < 0) {
        const outcome = recordParameterizedOutcome({ templateId: opts.templateId, outcome: "miss" });
        return { ok: false, reason: "missing_target", pruned: outcome.pruned };
      }
      const liveEl = opts.liveElements[refIndex]!;
      plan.push({
        op: "click",
        refIndex,
        element: liveEl,
        label: elementDisplayLabel(liveEl) || step.target.label || "",
      });
    } else if (step.action === "fill") {
      if (!step.slotRef || !matched.fillValue) {
        const outcome = recordParameterizedOutcome({ templateId: opts.templateId, outcome: "miss" });
        return { ok: false, reason: "missing_slot_value", pruned: outcome.pruned };
      }
      plan.push({ op: "type", text: matched.fillValue, slotRef: step.slotRef });
    } else if (step.action === "press") {
      const parsed = parsePressKey(step.key);
      if (!parsed) {
        const outcome = recordParameterizedOutcome({ templateId: opts.templateId, outcome: "miss" });
        return { ok: false, reason: "invalid_key", pruned: outcome.pruned };
      }
      plan.push({ op: "press", key: parsed.key, modifiers: parsed.modifiers });
    } else {
      const outcome = recordParameterizedOutcome({ templateId: opts.templateId, outcome: "miss" });
      return { ok: false, reason: `unsupported_step_${step.action}`, pruned: outcome.pruned };
    }
  }

  return { ok: true, plan };
}

async function matchSingleSlotSemantic(opts: {
  appScope: string;
  goal: string;
  cleanGoal: string;
  apiKey: string;
  fetchImpl: DecisionFetchLike;
  signal?: AbortSignal;
  timeoutMs: number;
}): Promise<
  | {
      ok: true;
      templateId: string;
      pattern: string;
      steps: CuaParameterizedStep[];
      slots: Record<string, string>;
      confidence: number;
    }
  | { ok: false; reason: string }
> {
  // Mode 2 is strictly single-slot (`slotCount === 1`).
  const candidates = listParameterizedTemplates({ surface: LIVE_SURFACE, scopeKey: opts.appScope })
    .filter((tpl) => tpl.slotCount === 1);
  if (candidates.length === 0) {
    return { ok: false, reason: "no_app_templates" };
  }

  const criteria: Record<string, string> = {
    NONE: "Does not match any learned template, asks a question, needs visual reasoning, or is a different/destructive task.",
  };
  candidates.forEach((tpl, index) => {
    criteria[`T${index}`] = `User is asking to run this learned workflow in ${opts.appScope} (possibly paraphrased): "${tpl.pattern}"`;
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (opts.signal?.aborted) {
    clearTimeout(timeout);
    return { ok: false, reason: "aborted" };
  }
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

  let httpRes: Response;
  try {
    httpRes = await opts.fetchImpl(GEMINI_DECISION_ENDPOINT, {
      method: "POST",
      headers: {
        "x-goog-api-key": opts.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: GEMINI_DECISION_MODEL,
        input: `ACTIVE APP: ${opts.appScope}\nUSER UTTERANCE: "${opts.goal}"`,
        questions: {
          template_pick: {
            type: "choice",
            instructions:
              "Pick the learned template T0..Tn ONLY if the user's utterance is clearly asking to execute that exact workflow with a new parameter (possibly paraphrased, e.g. 'pull up Drake' or 'look up Drake' matches 'search {slot0}'). Otherwise pick NONE.",
            criteria,
          },
          safe_replay: {
            type: "noul",
            instructions:
              "Is executing this template completely safe and read-only/navigational (TRUE), versus sending a message, replying, deleting, paying, or modifying a draft (FALSE)?",
          },
        },
      }),
      signal: controller.signal,
    });
  } catch {
    return { ok: false, reason: "decision_network_error" };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }

  if (!httpRes.ok) {
    return { ok: false, reason: `decision_http_${httpRes.status}` };
  }

  let payload: unknown;
  try {
    payload = await httpRes.json();
  } catch {
    return { ok: false, reason: "decision_invalid_json" };
  }

  const parsed = parseDecisionsPayload(payload);
  if (!parsed) {
    return { ok: false, reason: "decision_parse_failed" };
  }

  const pick = extractChoice(parsed.answers, "template_pick");
  const safeProb = extractNoul(parsed.answers, "safe_replay") ?? 0;
  if (!pick || pick.choice === "NONE" || pick.confidence < SEMANTIC_MIN_CONFIDENCE || safeProb < SEMANTIC_MIN_SAFE_PROB) {
    return {
      ok: false,
      reason: `semantic_rejected(${pick?.choice ?? "none"}:${(pick?.confidence ?? 0).toFixed(2)},safe=${safeProb.toFixed(2)})`,
    };
  }

  const idxMatch = /^T(\d+)$/.exec(pick.choice);
  const idx = idxMatch ? Number(idxMatch[1]) : -1;
  const selected = candidates[idx];
  if (!selected || selected.slotCount !== 1) {
    return { ok: false, reason: "semantic_bad_index" };
  }

  const slotValue = extractSingleSemanticSlot(opts.cleanGoal, opts.appScope);
  if (!slotValue) {
    return { ok: false, reason: "slot_extraction_failed" };
  }

  return {
    ok: true,
    templateId: selected.templateId,
    pattern: selected.pattern,
    steps: selected.steps,
    slots: { slot0: slotValue },
    confidence: pick.confidence,
  };
}

/**
 * Matches a live voice/screen goal against learned parameterized templates and
 * verifies every step against `liveElements` before returning an executable plan.
 *
 * Mode 1: pure local regex lookup (`~0.02 ms`, `$0`).
 * Mode 2: optional Gemini Decision 2 single-slot semantic match ONLY when `apiKey`
 *         is present and Mode 1 misses; fails closed if slot extraction or AX
 *         fingerprint verification fails.
 */
export async function tryMatchLiveTemplate(input: TryMatchLiveTemplateInput): Promise<LiveTemplateMatchResult> {
  const t0 = performance.now();
  const appScope = input.appScope.trim();
  const cleanGoal = stripGoalConversationalChrome(input.goal);
  if (
    !appScope
    || !cleanGoal
    || isDestructiveGoalText(input.goal)
    || isPasswordOrSecretGoalText(input.goal)
    || isDestructiveGoalText(cleanGoal)
    || isPasswordOrSecretGoalText(cleanGoal)
  ) {
    return { matched: false, reason: "blocked_or_empty", ms: performance.now() - t0 };
  }

  // Mode 1: Pure local regex lookup (~0.02 ms, $0 API).
  const localMatch = lookupParameterizedFlow({
    surface: LIVE_SURFACE,
    scopeKey: appScope,
    goal: input.goal,
  });

  if (localMatch) {
    const verified = verifyAndBuildLivePlan({
      templateId: localMatch.templateId,
      steps: localMatch.steps,
      slots: localMatch.slots,
      liveElements: input.liveElements,
      dialogs: input.dialogs,
    });
    if (!verified.ok) {
      return {
        matched: false,
        reason: verified.reason,
        templateId: localMatch.templateId,
        pruned: verified.pruned,
        ms: performance.now() - t0,
      };
    }
    return {
      matched: true,
      mode: "local",
      templateId: localMatch.templateId,
      pattern: localMatch.pattern,
      slots: localMatch.slots,
      plan: verified.plan,
      ms: performance.now() - t0,
    };
  }

  // Mode 2: Optional single-slot semantic lookup via Gemini Decision 2.
  const apiKey = input.apiKey?.trim() ?? "";
  if (!apiKey) {
    return { matched: false, reason: "no_local_template_match", ms: performance.now() - t0 };
  }

  const semantic = await matchSingleSlotSemantic({
    appScope,
    goal: input.goal,
    cleanGoal,
    apiKey,
    fetchImpl: input.fetchImpl ?? fetch,
    signal: input.signal,
    timeoutMs: input.semanticTimeoutMs ?? DEFAULT_SEMANTIC_TIMEOUT_MS,
  });
  if (!semantic.ok) {
    return { matched: false, reason: semantic.reason, ms: performance.now() - t0 };
  }

  const verified = verifyAndBuildLivePlan({
    templateId: semantic.templateId,
    steps: semantic.steps,
    slots: semantic.slots,
    liveElements: input.liveElements,
    dialogs: input.dialogs,
  });
  if (!verified.ok) {
    return {
      matched: false,
      reason: verified.reason,
      templateId: semantic.templateId,
      pruned: verified.pruned,
      ms: performance.now() - t0,
    };
  }

  return {
    matched: true,
    mode: "decision2_semantic",
    templateId: semantic.templateId,
    pattern: semantic.pattern,
    slots: semantic.slots,
    plan: verified.plan,
    confidence: semantic.confidence,
    ms: performance.now() - t0,
  };
}

/** Reports execution outcome for a matched live template (`hit` resets misses; 3rd `miss` auto-prunes). */
export function recordLiveTemplateOutcome(input: {
  templateId: string;
  outcome: "hit" | "miss";
  savedMs?: number | null;
}): CuaParameterizedOutcomeResult {
  return recordParameterizedOutcome(input);
}

/** Converts a verified `LivePlannedStep[]` plan directly into `ScreenControlBatchStep[]` for dispatch. */
export function planToScreenControlBatchSteps(plan: readonly LivePlannedStep[]): ScreenControlBatchStep[] {
  return plan.map((step): ScreenControlBatchStep => {
    if (step.op === "click") return { op: "click", target: { ref: step.refIndex } };
    if (step.op === "type") return { op: "type", text: step.text };
    return {
      op: "press",
      key: step.key,
      ...(step.modifiers.length > 0 ? { modifiers: step.modifiers } : {}),
    };
  });
}

/** Stateful convenience wrapper for `LiveControlSession` holding optional Decision 2 config. */
export class LiveParamTemplateMemory {
  constructor(
    private readonly opts: {
      getApiKey?: () => string | undefined;
      fetchImpl?: DecisionFetchLike;
      semanticTimeoutMs?: number;
    } = {},
  ) {}

  learn(input: LearnFromLiveRunInput): CuaRecordParameterizedResult {
    return learnFromLiveRun(input);
  }

  tryMatch(
    input: Omit<TryMatchLiveTemplateInput, "apiKey" | "fetchImpl" | "semanticTimeoutMs"> & {
      apiKey?: string;
    },
  ): Promise<LiveTemplateMatchResult> {
    return tryMatchLiveTemplate({
      ...input,
      apiKey: input.apiKey ?? this.opts.getApiKey?.(),
      fetchImpl: this.opts.fetchImpl,
      semanticTimeoutMs: this.opts.semanticTimeoutMs,
    });
  }

  recordOutcome(input: {
    templateId: string;
    outcome: "hit" | "miss";
    savedMs?: number | null;
  }): CuaParameterizedOutcomeResult {
    return recordLiveTemplateOutcome(input);
  }

  toBatchSteps(plan: readonly LivePlannedStep[]): ScreenControlBatchStep[] {
    return planToScreenControlBatchSteps(plan);
  }
}
