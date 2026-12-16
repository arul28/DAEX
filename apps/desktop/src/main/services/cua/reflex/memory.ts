import type { CuaFlowKey, CuaFlowStep, CuaLiveElement } from "../../../../shared/types/cuaMuscleMemory";
import type { ReflexMuscleMemoryAdapter, ReflexResult } from "../../../../shared/types/cuaReflex";
import {
  fingerprintElement, lookupFlow, matchStep, recordFlow, recordHealedStep, recordReplayOutcome,
} from "../muscleMemory/cuaMuscleMemory";

export type ReplayScreen = { nodes: CuaLiveElement[]; dialogs: string[] };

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
  const memory: ReflexMuscleMemoryAdapter = {
    match({ observation, step }) {
      expectedClickHash = undefined;
      started = performance.now();
      const saved = flow?.steps[step];
      if (!saved || saved.risky == null || (saved.action !== "click" && saved.action !== "toggle")) return { status: "miss" };
      const { nodes, dialogs } = screen();
      const match = matchStep(saved, nodes, { surface: key.surface, dialogs });
      if (!match.matched) return { status: match.reason === "missing_target" ? "mismatch" : "blocked" };
      if (!match.element || match.toggle === "unknown") return { status: "blocked" };
      const target = observation.elements[nodes.indexOf(match.element)];
      if (!target || target.disabled || !target.label || (saved.action === "toggle") !== (target.checked != null)) return { status: "blocked" };
      if (match.toggle === "already_set") {
        if (steps.length === step) steps.push(saved);
        satisfied++;
        return { status: step + 1 === flow?.steps.length ? "done" : "skip" };
      }
      if (saved.action === "click" && step + 1 === flow?.steps.length) expectedClickHash = saved.expect?.stateHash;
      replayed++;
      return { status: "hit", ref: target.ref, label: target.label, risky: saved.risky,
        finalToggle: saved.action === "toggle" && step + 1 === flow?.steps.length };
    },
    recordStep({ observation, step }, action, risky) {
      if (steps.length !== step || !("ref" in action)) return;
      const index = observation.elements.findIndex((item) => item.ref === action.ref);
      const { nodes, dialogs } = screen();
      const node = nodes[index];
      if (!node) return;
      const checked = observation.elements[index]?.checked;
      const toggle = typeof checked === "boolean";
      const result = fingerprintElement(toggle ? "toggle" : "click", node, nodes, { surface: key.surface, dialogs, typed });
      if (!result.ok) return;
      steps.push({ target: result.fingerprint, risky, ...(toggle ? { action: "toggle", to: !checked } : { action: "click" }) });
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
