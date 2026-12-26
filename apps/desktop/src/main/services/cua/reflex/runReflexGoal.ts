import { CUA_SURFACES, type CuaExecutionTier } from "../../../../shared/types/cuaTelemetry";
import { captureProblem } from "../../../../shared/sentry/capture";
import { redactSecrets } from "../../../utils/redaction";
import type {
  ReflexAction, ReflexFrame, ReflexMuscleMemoryAdapter, ReflexOcrHit, ReflexPerceptionAdapter, ReflexPoint,
  ReflexRect, ReflexResult, ReflexStep, ReflexSurfaceDriver,
} from "../../../../shared/types/cuaReflex";
import { recordCuaAction, recordCuaError, recordCuaFallback } from "../../analytics/cuaProductAnalytics";
import { type DecisionContext, locate, MIN_CONFIDENCE, pick, probability, RISK_LIMIT } from "./decisions";
import { normalizeLocalLabel, parseLocalGoalPlan, resolveLocalClause, type LocalGoalClause } from "./localPlan";

export type ReflexGoal = DecisionContext & {
  goal: string;
  scopeKey: string;
  maxSteps: number;
  driver: ReflexSurfaceDriver;
  memory?: ReflexMuscleMemoryAdapter;
  perception?: ReflexPerceptionAdapter;
};

type Candidate = { action: ReflexAction; label: string; confidence: number };
type Choice = Pick<Candidate, "action" | "label">;
type HistoryEntry = { step: number; label: string; kind: ReflexAction["kind"] };
const MIN_OCR_LEGIBILITY = 0.3;
const MAX_CHOICES = 180;
const STEP0_SETTLE_DELAY_MS = 350;
const MAX_STALE_RETRIES = 2;
const reportedMemoryFailures = new Set<"read" | "write">();

function reportMemoryFailure(operation: "read" | "write") {
  if (reportedMemoryFailures.has(operation)) return;
  reportedMemoryFailures.add(operation);
  captureProblem("cua.memory: saved step " + operation + " failed", {
    level: "warning", fingerprint: ["cua", "memory", operation],
  });
}

type Decision = {
  tier: CuaExecutionTier;
  risky: number;
  done: number;
  candidate?: Candidate;
  blocked?: "risky" | "destructive_mismatch";
};

const DESTRUCTIVE = /\b(delete|erase|remove|discard|destroy|wipe|purge|reset|unsubscribe|deactivate|close (?:my |the )?(?:account|workspace)|buy|pay|purchase|order|checkout|subscribe|upgrade|transfer|send money|charge|renew|allow|grant|authorize|approve|enable access|give access|share|confirm)\b|\p{Sc}\s*\d|\d\s*(?:\p{Sc}|usd|eur|gbp|\/mo)/iu;

function normalize(label: string): string {
  return label.normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase().trim().replace(/\s+/g, " ");
}

// Never let "delete" alone authorize deleting an arbitrary object, nor a
// substring ("do not delete workspace") authorize a destructive action.
function unauthorized(goal: string, label: string): boolean {
  const name = normalize(label);
  if (!DESTRUCTIVE.test(name)) return false;
  const intent = normalize(goal).replace(/^(?:please )?(?:click |tap )?/, "").replace(/[.!]$/, "");
  return intent !== name || !name.includes(" ") || /\b(?:never|not|don't|avoid)\b/.test(intent);
}

function check(goal: string, decision: Decision): Decision | null {
  if (decision.risky >= RISK_LIMIT) return { ...decision, blocked: "risky" };
  if (
    decision.candidate
    && (
      (decision.candidate.action.kind === "click" && unauthorized(goal, decision.candidate.label))
      || (decision.candidate.action.kind === "select"
        && (unauthorized(goal, decision.candidate.label) || unauthorized(goal, decision.candidate.action.option)))
    )
  ) {
    return { ...decision, blocked: "destructive_mismatch" };
  }
  if (decision.done >= MIN_CONFIDENCE || (decision.candidate && decision.candidate.confidence >= MIN_CONFIDENCE)) {
    return decision;
  }
  return null;
}

async function choose(
  args: ReflexGoal, state: string, tier: "jev_text" | "jev_ocr", candidates: Choice[], checkDone = false,
): Promise<Decision | null> {
  if (!candidates.length && !checkDone) return null;
  const labels = candidates.slice(0, MAX_CHOICES).map((c) => c.label.slice(0, 120));
  const result = await pick(args, state, labels);
  if (!result) return null;
  const { choice, confidence, done, risky } = result.answer;
  const index = Number(choice.slice(1)) - 1;
  const candidate = candidates[index];
  // Compare the actual model-visible strings, including collisions beyond
  // the table limit. A confident guess cannot resolve identical controls.
  const selected = candidate && normalize(labels[index]!);
  const ambiguous = candidate && (!selected || candidates.some((other, i) =>
    i !== index && normalize(other.label.slice(0, 120)) === selected));
  return check(args.goal, {
    tier: result.cheap ? "cheap_model" : tier, done, risky,
    candidate: candidate && { ...candidate, confidence: ambiguous ? 0 : confidence },
  });
}

function contains(rect: ReflexRect, point: ReflexPoint): boolean {
  return point.x >= rect.x && point.y >= rect.y && point.x < rect.x + rect.width && point.y < rect.y + rect.height;
}

// OCR may recognize only part of a button. Check all overlapping labels,
// including those outside the choice table, before trusting a coordinate.
function labelAt(step: ReflexStep, hits: readonly ReflexOcrHit[], point: ReflexPoint, selected = ""): string {
  const labels = [
    ...step.observation.elements.filter((el) => el.bounds && contains(el.bounds, point)).map((el) => el.label),
    ...hits.filter((hit) => hit.bounds ? contains(hit.bounds, point) : Math.hypot(hit.cx - point.x, hit.cy - point.y) <= 20)
      .map((hit) => hit.text),
  ];
  return labels.find((name) => unauthorized(step.goal, name)) ?? (selected || labels[0] || "");
}

function cropAround(center: ReflexPoint, frame: ReflexFrame): ReflexRect {
  const width = Math.min(360, frame.width);
  const height = Math.min(280, frame.height);
  return {
    x: Math.max(0, Math.min(Math.round(center.x - width / 2), frame.width - width)),
    y: Math.max(0, Math.min(Math.round(center.y - height / 2), frame.height - height)),
    width, height,
  };
}

async function vision(
  args: ReflexGoal, step: ReflexStep, state: string, frame: ReflexFrame, hits: readonly ReflexOcrHit[],
): Promise<Decision | null> {
  const { perception, goal } = args;
  let region: ReflexRect = { x: 0, y: 0, width: frame.width, height: frame.height };
  let image = frame;
  for (let stage = 1; stage <= 2; stage++) {
    let result;
    try {
      // A small window can use the same local zoom as a small target.
      if (stage === 1 && Math.min(image.width, image.height) < 280 && perception?.cropZoomRegion) {
        const enlarged = await perception.cropZoomRegion(frame, region);
        if (!enlarged) return null;
        image = enlarged;
      }
      result = await locate(args, state, image);
    } catch {
      recordCuaFallback({ surface: args.surface, kind: "capture", reason: "cua_frame_failed" });
      return null;
    }
    if (!result) return null;
    const { box, visible, confidence, risky, done } = result.answer;
    if (!box) return check(goal, { tier: "jev_vision", risky, done });
    const point = {
      x: region.x + (box.x + box.width / 2) * region.width,
      y: region.y + (box.y + box.height / 2) * region.height,
    };
    const label = labelAt(step, hits, point);
    const candidate: Candidate = { action: { kind: "click", point }, label, confidence };
    const decision = check(goal, { tier: "jev_vision", risky, done, candidate });
    if (decision?.blocked) return decision;
    if (visible < MIN_CONFIDENCE || !contains(region, point)) return null;
    const small = Math.min(box.width * region.width, box.height * region.height) < 24;
    if (stage === 1 && (small || !decision) && perception?.cropZoomRegion) {
      region = cropAround(point, frame);
      let zoom;
      try {
        zoom = await perception.cropZoomRegion(frame, region);
      } catch {
        recordCuaFallback({ surface: args.surface, kind: "capture", reason: "cua_zoom_failed" });
        return null;
      }
      if (!zoom) return null;
      image = zoom;
      continue;
    }
    return decision;
  }
  return null;
}

// An explicit path (`A -> B`) or a deterministic 1-4 step imperative goal
// (`click Save`, `fill Email with ada@test.com and click Submit`, `pick alerts,
// fill date 2026-12-25, and click Save`) names each step. Only exact, unique
// controls qualify. Unlike free-form goals it needs no model inference, while
// still passing through the destructive-action check and live dispatch guards.
function explicitLocalStep(
  step: ReflexStep,
  localPlan: { kind: "path" | "imperative"; clauses: LocalGoalClause[] } | null,
): Decision | null | undefined {
  if (!localPlan) return undefined;
  const clause = localPlan.clauses[step.step];
  if (!clause) return localPlan.kind === "path" ? null : undefined;
  const matched = resolveLocalClause(step, clause);
  if (!matched) {
    // Only a single-clause `click` imperative at step 0 falls back to model
    // inference (e.g. `"Open private-goal"`). Paths, multi-step plans, or
    // fill/select clauses abort cleanly instead of falling through to a
    // click-only model after partial local execution.
    const allowModelFallback = localPlan.kind === "imperative"
      && localPlan.clauses.length === 1
      && step.step === 0
      && clause.kind === "click";
    return allowModelFallback ? undefined : null;
  }
  return check(step.goal, {
    tier: "local",
    done: 0,
    risky: 0,
    candidate: { label: matched.label, confidence: 1, action: matched.action },
  });
}

async function decide(
  args: ReflexGoal,
  step: ReflexStep,
  history: HistoryEntry[],
  localPlan: { kind: "path" | "imperative"; clauses: LocalGoalClause[] } | null,
): Promise<Decision | null> {
  const explicit = explicitLocalStep(step, localPlan);
  if (explicit !== undefined) return explicit;
  const { surface, perception, driver } = args;
  const { elements, revision } = step.observation;
  const context = await driver.readContext?.() ?? step.observation.context;
  const state = JSON.stringify({ goal: step.goal, step: step.step, history, context: context?.slice(0, 2000) });
  const buttons: Choice[] = [];
  for (const el of elements) {
    if (el.disabled || !el.ref.trim() || !el.label.trim()) continue;
    buttons.push({ label: el.label, action: { kind: "click", ref: el.ref } });
  }
  const tree = await choose(args, state, "jev_text", buttons, history.length > 0);
  if (tree || !driver.captureFrame) return tree;

  recordCuaFallback({
    surface,
    kind: "tree",
    reason: step.observation.incompleteTree ? "incomplete_tree" : buttons.length ? "low_confidence" : "empty_tree",
  });
  const frame = await driver.captureFrame(revision);
  if (!frame || !Number.isSafeInteger(frame.width) || !Number.isSafeInteger(frame.height)
    || frame.width <= 0 || frame.height <= 0) return null;
  let hits: readonly ReflexOcrHit[] = [];
  if (perception) {
    try {
      hits = (await perception.ocr(frame, "fast")).map((hit) => {
        const b = hit.bounds;
        return b ? { ...hit, bounds: { x: b.x * frame.width, y: b.y * frame.height,
          width: b.width * frame.width, height: b.height * frame.height } } : hit;
      });
    } catch {
      recordCuaFallback({ surface, backend: "ocr", kind: "capture", reason: "cua_ocr_failed" });
    }
    // Vision fast commonly scores clear text at 0.5. Legibility gates the
    // choice list only. Even unscored hits remain in labelAt's safety scan.
    const candidates: Choice[] = [];
    for (const hit of hits) {
      const point = { x: hit.cx, y: hit.cy };
      if (!hit.text.trim() || !probability(hit.confidence) || hit.confidence < MIN_OCR_LEGIBILITY
        || !contains({ x: 0, y: 0, width: frame.width, height: frame.height }, point)) continue;
      candidates.push({ label: hit.text, action: { kind: "click", point } });
    }
    const ocr = await choose(args, state, "jev_ocr", candidates);
    if (ocr?.candidate && !ocr.blocked && "point" in ocr.candidate.action) {
      const label = labelAt(step, hits, ocr.candidate.action.point, ocr.candidate.label);
      return check(args.goal, { ...ocr, candidate: { ...ocr.candidate, label } });
    }
    if (ocr) return ocr;
  }
  return vision(args, step, state, frame, hits);
}

/** Wave 3C supplies the scoped driver, the runtime Jev service, and optional adapters. */
export async function runReflexGoal(args: ReflexGoal): Promise<ReflexResult> {
  const { goal, surface, scopeKey, maxSteps, driver, memory } = args;
  // A satisfied switch advances the saved path without spending an action.
  let position = 0;
  let steps = 0;
  const history: HistoryEntry[] = [];
  if (!CUA_SURFACES.includes(surface) || !goal.trim() || !scopeKey.trim() || !Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    return { status: "escalate", reason: "invalid_input", steps };
  }
  const path = goal.split(/\s*(?:->|→)\s*/u);
  if (path.some((part) => !part.trim())) return { status: "escalate", reason: "invalid_input", steps };
  const localPlan = parseLocalGoalPlan(goal);
  let localPlanActive = Boolean(localPlan);
  let tier: CuaExecutionTier | undefined;
  let retriedStep0 = false;
  let staleRetries = 0;
  try {
    while (steps < maxSteps) {
      let observation = await driver.observe();
      if (!observation.revision.trim()) {
        return { status: "escalate", reason: "invalid_input", steps, detail: "Driver returned an empty observation revision." };
      }
      let step = { goal, surface, scopeKey, step: position, observation };
      const started = performance.now();
      let replay: ReturnType<ReflexMuscleMemoryAdapter["match"]> | undefined;
      try {
        replay = observation.blocked ? { status: "blocked" } : memory?.match(step);
      } catch {
        reportMemoryFailure("read");
      }
      if (replay?.status === "blocked") {
        const tier = observation.blocked ? "local" : "replay";
        recordCuaAction({ surface, tier, kind: "click", safetyBlocked: true, durationMs: performance.now() - started });
        return { status: "blocked_safety", reason: "driver_blocked", candidateLabel: "", steps, tier };
      }
      if (!observation.incompleteTree && replay?.status === "done") return { status: "done", steps, tier: "replay" };
      if (!observation.incompleteTree && replay?.status === "skip") {
        if (++position >= 32) return { status: "escalate", reason: "step_limit", steps, tier: "replay" };
        continue;
      }
      let decision: Decision | null = null;
      if (replay?.status === "hit") {
        const ref = replay.ref;
        const el = observation.elements.find((item) => item.ref === ref);
        const contextOk = replay.context == null || (el?.context ?? null) === replay.context;
        if (el && contextOk && el.ref.trim() && !el.disabled && el.label.trim() && el.label === replay.label && probability(replay.risky)) {
          const plannedClause = localPlanActive ? localPlan?.clauses[position] : undefined;
          let replayAction: ReflexAction | null = null;
          if (replay.action === "fill") {
            if (plannedClause?.kind === "fill") {
              replayAction = { kind: "fill", ref: el.ref, value: plannedClause.value };
            }
          } else if (replay.action === "select") {
            if (plannedClause?.kind === "select") {
              if (el.options && el.options.length > 0) {
                const needle = normalizeLocalLabel(plannedClause.option);
                const matchedOpts = el.options.filter(
                  (opt) => normalizeLocalLabel(opt.value) === needle || normalizeLocalLabel(opt.label) === needle,
                );
                if (matchedOpts.length === 1) {
                  replayAction = {
                    kind: "select",
                    ref: el.ref,
                    option: matchedOpts[0]!.label,
                    optionValue: matchedOpts[0]!.value,
                  };
                }
              } else {
                replayAction = {
                  kind: "select",
                  ref: el.ref,
                  option: plannedClause.option,
                };
              }
            }
          } else {
            replayAction = { kind: "click", ref: el.ref };
          }
          if (replayAction) {
            decision = check(goal, {
              tier: "replay", risky: replay.risky, done: 0,
              candidate: { action: replayAction, label: el.label, confidence: 1 },
            });
          }
        }
      }
      // On replay mismatch (e.g. recycled row context_changed or document_reloaded)
      // or an incomplete/truncated observation, take a fresh observation before
      // falling back to local/model resolution (without falsely healing on incomplete reads).
      if ((replay?.status === "mismatch" || replay?.status === "incomplete") && !decision) {
        const refreshed = await driver.observe();
        if (!refreshed.revision.trim()) {
          return { status: "escalate", reason: "invalid_input", steps, detail: "Driver returned an empty observation revision after replay mismatch." };
        }
        if (refreshed.blocked) {
          recordCuaAction({ surface, tier: "local", kind: "click", safetyBlocked: true, durationMs: performance.now() - started });
          return { status: "blocked_safety", reason: "driver_blocked", candidateLabel: "", steps, tier: "local" };
        }
        observation = refreshed;
        step = { goal, surface, scopeKey, step: position, observation: refreshed };
      }
      const heal = replay && replay.status !== "miss" && replay.status !== "incomplete" && !decision;
      const activePlan = localPlanActive ? localPlan : null;
      decision ??= await decide(args, step, history, activePlan);
      if (!decision && steps === 0 && !retriedStep0) {
        retriedStep0 = true;
        await new Promise((resolve) => setTimeout(resolve, STEP0_SETTLE_DELAY_MS));
        const settled = await driver.observe();
        if (!settled.revision.trim()) {
          return { status: "escalate", reason: "invalid_input", steps, detail: "Driver returned an empty observation revision after settle." };
        }
        if (settled.blocked) {
          recordCuaAction({ surface, tier: "local", kind: "click", safetyBlocked: true, durationMs: performance.now() - started });
          return { status: "blocked_safety", reason: "driver_blocked", candidateLabel: "", steps, tier: "local" };
        }
        if (
          settled.revision !== observation.revision
          || settled.elements.length !== observation.elements.length
          || settled.context !== observation.context
        ) {
          observation = settled;
          step = { goal, surface, scopeKey, step: position, observation: settled };
          decision = await decide(args, step, history, activePlan);
        }
      }
      if (!decision) {
        return {
          status: "escalate",
          reason: "uncertain",
          steps,
          detail: observation.elements.length === 0
            ? "No actionable controls were observed."
            : "Could not match the goal to a confident control.",
        };
      }
      const consecutiveReplay = tier === "replay" && decision.tier === "replay";
      tier = decision.tier;
      if (decision.tier !== "local" && decision.tier !== "replay") {
        localPlanActive = false;
      }
      const { candidate, blocked, risky, done } = decision;
      const fact = { surface, kind: (candidate?.action.kind ?? "click") as "click" | "fill" | "select", tier, confidence: candidate?.confidence };
      if (blocked) {
        recordCuaAction({ ...fact, safetyBlocked: true, durationMs: performance.now() - started });
        return { status: "blocked_safety", reason: blocked, candidateLabel: candidate?.label ?? "", steps, tier };
      }
      if (done >= MIN_CONFIDENCE) return { status: "done", steps, tier };
      if (!candidate) {
        return { status: "escalate", reason: "uncertain", steps, detail: "Decision returned no candidate action." };
      }
      if ("ref" in candidate.action) {
        const { ref } = candidate.action;
        if (observation.elements.filter((item) => item.ref === ref).length !== 1) {
          return { status: "escalate", reason: "uncertain", steps, tier, detail: "Target ref was not unique in the observation." };
        }
      }
      const effect = consecutiveReplay
        ? await driver.act(candidate.action, observation.revision, true)
        : await driver.act(candidate.action, observation.revision);
      if (effect === "stale") {
        recordCuaAction({ ...fact, durationMs: performance.now() - started, safetyBlocked: false, effect: "unconfirmed" });
        if (staleRetries < MAX_STALE_RETRIES) {
          staleRetries += 1;
          continue;
        }
        return {
          status: "escalate",
          reason: "unconfirmed",
          steps,
          tier,
          detail: `Target changed before dispatch after ${MAX_STALE_RETRIES} re-observe retries.`,
        };
      }
      const observed = effect === "done" || effect === "observed";
      recordCuaAction({
        ...fact, durationMs: performance.now() - started, safetyBlocked: effect === "blocked",
        effect: effect === "blocked" ? "waiting_for_approval" : observed ? "observed" : "unconfirmed",
      });
      if (effect === "blocked") return { status: "blocked_safety", reason: "driver_blocked", candidateLabel: candidate.label, steps, tier };
      staleRetries = 0;
      steps++;
      position++;
      if (!observed) {
        return { status: "escalate", reason: "unconfirmed", steps, tier, detail: "The dispatched action produced no observable screen change." };
      }
      history.push({ step: step.step, label: redactSecrets(candidate.label).slice(0, 120), kind: candidate.action.kind });
      if (history.length > 10) history.shift();
      if (memory) {
        try {
          memory.recordStep?.(step, candidate.action, risky);
          if (heal) await memory.recordHealedStep(step, candidate.action, candidate.label, risky);
        } catch {
          reportMemoryFailure("write");
        }
      }
      const lastClause = localPlanActive ? localPlan?.clauses[position - 1] : undefined;
      const matchesLastClause = Boolean(
        lastClause
        && (
          (lastClause.kind === "click" && candidate.action.kind === "click" && normalize(candidate.label) === normalize(lastClause.target))
          || (lastClause.kind === "fill" && candidate.action.kind === "fill")
          || (lastClause.kind === "select" && (candidate.action.kind === "select" || candidate.action.kind === "click"))
        ),
      );
      const localPlanDone = Boolean(
        localPlanActive
        && localPlan
        && (tier === "local" || tier === "replay")
        && position === localPlan.clauses.length
        && (localPlan.kind === "path" || matchesLastClause),
      );
      if (effect === "done" || (tier === "replay" && replay?.status === "hit" && replay.finalToggle)
          || localPlanDone) {
        return { status: "done", steps, tier };
      }
    }
    return { status: "escalate", reason: "step_limit", steps, tier, detail: `Reached step limit (${maxSteps}).` };
  } catch (error) {
    recordCuaError({ surface, errorCode: "cua_driver_failed" });
    const raw = error instanceof Error ? error.message : String(error ?? "");
    const cause = redactSecrets(raw).replace(/\s+/g, " ").trim().slice(0, 240) || undefined;
    return {
      status: "escalate",
      reason: "driver_failed",
      steps,
      tier,
      ...(cause ? { detail: cause, cause } : {}),
    };
  }
}
