import type { CuaFlowKey, CuaFlowStep, CuaLiveElement } from "../../../../shared/types/cuaMuscleMemory";
import type { ReflexMuscleMemoryAdapter, ReflexResult } from "../../../../shared/types/cuaReflex";
import {
  fingerprintElement, lookupFlow, matchStep, recordFlow, recordHealedStep, recordReplayOutcome,
} from "../muscleMemory/cuaMuscleMemory";

export type ReplayScreen = {
  nodes: CuaLiveElement[];
  dialogs: string[];
  /** Live document `performance.timeOrigin` (web/CDP surfaces), for recycled/reloaded document safety. */
  timeOrigin?: number | null;
};

// Keep the pre-action screen until the next observe, even if act has already
// read the next one. A failed run must never create a partial recording.
export function reflexMemory(key: CuaFlowKey, screen: () => ReplayScreen, typed: readonly string[]) {
  const flow = lookupFlow(key);
  const steps: CuaFlowStep[] = [];
  const heals = new Map<number, number>();
  let started = 0;
  let replayed = 0;
  let satisfied = 0;
  let expectedClickHash: string | undefined;
  let boundTimeOrigin: number | null = null;
  const memory: ReflexMuscleMemoryAdapter = {
    match({ observation, step }) {
      expectedClickHash = undefined;
      started = performance.now();
      const saved = flow?.steps[step];
      if (
        !saved
        || saved.risky == null
        || (saved.action !== "click" && saved.action !== "toggle" && saved.action !== "fill" && saved.action !== "select")
      ) {
        return { status: "miss" };
      }
      const { nodes, dialogs, timeOrigin: screenTimeOrigin } = screen();
      const liveTimeOrigin = typeof observation.timeOrigin === "number" && Number.isFinite(observation.timeOrigin)
        ? observation.timeOrigin
        : (typeof screenTimeOrigin === "number" && Number.isFinite(screenTimeOrigin) ? screenTimeOrigin : null);
      if (
        typeof observation.timeOrigin === "number"
        && Number.isFinite(observation.timeOrigin)
        && typeof screenTimeOrigin === "number"
        && Number.isFinite(screenTimeOrigin)
        && observation.timeOrigin !== screenTimeOrigin
      ) {
        return { status: "mismatch", reason: "document_reloaded" };
      }
      if (step === 0 && liveTimeOrigin != null) {
        boundTimeOrigin = liveTimeOrigin;
      }
      const match = matchStep(saved, nodes, {
        surface: key.surface,
        dialogs,
        timeOrigin: liveTimeOrigin,
        expectedTimeOrigin: step > 0 ? boundTimeOrigin : null,
        incompleteTree: observation.incompleteTree === true,
      });
      if (!match.matched) {
        if (match.reason === "incomplete_tree") {
          return { status: "incomplete", reason: "incomplete_tree" };
        }
        if (match.reason === "missing_target" || match.reason === "context_changed" || match.reason === "document_reloaded") {
          return { status: "mismatch", reason: match.reason };
        }
        return { status: "blocked", reason: match.reason };
      }
      if (!match.element || match.toggle === "unknown") return { status: "blocked" };
      const target = observation.elements[nodes.indexOf(match.element)];
      if (!target || target.disabled || !target.label || (saved.action === "toggle") !== (target.checked != null)) {
        return { status: "blocked" };
      }
      // Re-verify row/container context against the observation element itself
      // so a recycled row between screen capture and replay dispatch never fires.
      const savedContext = saved.target.context ?? "";
      const liveObsContext = (target.context ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      const liveNodeContext = (match.element.context ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      if (liveObsContext !== liveNodeContext || (savedContext && liveObsContext !== savedContext)) {
        return { status: "mismatch", reason: "context_changed" };
      }
      if (match.toggle === "already_set") {
        if (steps.length === step) steps.push(saved);
        satisfied++;
        return { status: step + 1 === flow?.steps.length ? "done" : "skip" };
      }
      if (saved.action === "click" && step + 1 === flow?.steps.length) expectedClickHash = saved.expect?.stateHash;
      replayed++;
      const replayAction = saved.action === "fill" ? "fill" : saved.action === "select" ? "select" : "click";
      return {
        status: "hit",
        ref: target.ref,
        label: target.label,
        risky: saved.risky,
        action: replayAction,
        ...(target.context ? { context: target.context } : {}),
        finalToggle: saved.action === "toggle" && step + 1 === flow?.steps.length,
      };
    },
    recordStep({ observation, step }, action, risky) {
      if (steps.length !== step || !("ref" in action)) return;
      const index = observation.elements.findIndex((item) => item.ref === action.ref);
      const { nodes, dialogs } = screen();
      const node = nodes[index];
      if (!node) return;
      const checked = observation.elements[index]?.checked;
      const toggle = action.kind === "click" && typeof checked === "boolean";
      const nonToggleAction: "click" | "fill" | "select" =
        action.kind === "fill" ? "fill" : action.kind === "select" ? "select" : "click";
      const stepAction = toggle ? "toggle" : nonToggleAction;
      const result = fingerprintElement(stepAction, node, nodes, { surface: key.surface, dialogs, typed });
      if (!result.ok) return;
      if (toggle) {
        steps.push({ target: result.fingerprint, risky, action: "toggle", to: !checked });
      } else {
        steps.push({ target: result.fingerprint, risky, action: nonToggleAction });
      }
    },
    recordHealedStep({ step }) {
      if (steps[step]) heals.set(step, performance.now() - started);
    },
  };
  return {
    memory,
    startsWithToggle: flow?.steps[0]?.action === "toggle",
    confirmsFinalClick(hash: string) {
      return expectedClickHash === hash;
    },
    finish(result: ReflexResult, lastClickHash?: string) {
      const done = result.status === "done";
      const complete = done && steps.length === result.steps + satisfied && steps.length > 0;
      if (flow) {
        const hit = done && result.tier === "replay" && replayed === result.steps;
        if (complete && steps.length === flow.steps.length) {
          for (const [index, healMs] of heals) {
            const next = steps[index]!;
            const old = flow.steps[index]!;
            if (old.action === next.action && (old.action !== "toggle" || (next.action === "toggle" && old.to === next.to))) {
              recordHealedStep({ flowId: flow.flowId, stepIndex: index, newFingerprint: next.target, risky: next.risky, typed, healMs });
            }
          }
        }
        recordReplayOutcome({ flowId: flow.flowId, outcome: hit || (complete && replayed + heals.size + satisfied === flow.steps.length) ? "hit" : "miss" });
      } else if (complete) {
        const last = steps[steps.length - 1]!;
        if (last.action === "click" && lastClickHash) last.expect = { kind: "changed", stateHash: lastClickHash };
        recordFlow({ ...key, steps, typed });
      }
    },
  };
}
