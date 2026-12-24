import {
  APPLE_PLAN_SIM_MODEL_CHOICES_MAX,
  APPLE_PLAN_SIM_MODEL_QUESTION_ID,
  type ApplePlanCardMetadata,
  type ApplePlanSimulatorModel,
  type MobilePlan,
  type MobilePlanIntent,
} from "../../../shared/applePlan";
import { appleSimulatorModelChoices } from "../../../shared/appleRuntimeVersions";
import { captureProblem } from "../../../shared/sentry/capture";
import type { AppleInstalledRuntime } from "../../../shared/types/iosSimulator";
import type { CardRequestChatInput } from "../chat/chatCardRequest";
import type { ApplePlanPrefsStore } from "./applePlanPrefs";

/**
 * The Apple plan card's "Simulator: <model> · Change" line: which model a NEW
 * lane device would be on this Mac, the models the person can pick instead,
 * and saving the pick as the project's `sim_model`.
 */

/** This Mac's installed simulator runtimes (with the models each runs) and the model its last lane device was made from. */
export type AppleSimulatorModels = { runtimes: AppleInstalledRuntime[]; lastDeviceType: string | null };

/** Routes that run on this Mac's lane simulator, so make one when the lane has none. */
const NEW_LANE_SIMULATOR_ROUTES = new Set(["local-mac", "watch-in-mobile"]);
const NEW_LANE_SIMULATOR_INTENTS = new Set<MobilePlanIntent>(["preview", "test", "my-iphone"]);

/**
 * The options of a plan that would make a new lane device on this Mac (a
 * preview or a test here, or streaming to the phone from here, in a lane with
 * no device yet). Empty when the simulator line does not apply. Only this
 * Mac's installed models are known here; another Mac's row gets no line.
 */
export function newLaneSimulatorOptionIds(plan: Pick<MobilePlan, "intent" | "options" | "facts">, laneId: string | null): string[] {
  if (!NEW_LANE_SIMULATOR_INTENTS.has(plan.intent) || !laneId || plan.facts.host.hasLaneSimulator) return [];
  return plan.options.filter((option) => NEW_LANE_SIMULATOR_ROUTES.has(option.id) && !option.unavailable).map((option) => option.id);
}

/**
 * The simulator line for `optionIds` (from `newLaneSimulatorOptionIds`).
 * `current` is the project's chosen model (`preferred`), else its last-used
 * one (`last`), while an installed runtime runs it; null otherwise (the person
 * picks first). Null when this Mac runs no iPhone or iPad model.
 */
export function buildApplePlanSimulatorModel(input: {
  optionIds: string[];
  runtimes: readonly AppleInstalledRuntime[];
  preferred: string | null;
  last: string | null;
}): ApplePlanSimulatorModel | null {
  const all = appleSimulatorModelChoices(input.runtimes);
  if (!all.length) return null;
  const installed = (id: string | null) => (id ? all.find((model) => model.id === id) ?? null : null);
  const current = installed(input.preferred?.trim() || null) ?? installed(input.last?.trim() || null);
  const choices = all.slice(0, APPLE_PLAN_SIM_MODEL_CHOICES_MAX);
  // The model a new device would be is always one of the choices.
  if (current && !choices.some((model) => model.id === current.id)) choices[choices.length - 1] = current;
  return { optionIds: input.optionIds, current, choices };
}

/** The simulator line, for the options of this plan that can still be picked. */
export function cardSimulatorModel(plan: Pick<MobilePlan, "simulatorModel" | "options">): ApplePlanSimulatorModel | null {
  const line = plan.simulatorModel;
  if (!line) return null;
  const optionIds = line.optionIds.filter((id) => plan.options.some((option) => option.id === id && !option.unavailable));
  return optionIds.length && line.choices.length ? { ...line, optionIds } : null;
}

type CardQuestion = NonNullable<Parameters<CardRequestChatInput>[0]["questions"]>[number];

/** The card's simulator question: the model a new lane device starts as. Null when the card has no simulator line. */
export function simulatorModelQuestion(card: Pick<ApplePlanCardMetadata, "simulatorModel">): CardQuestion | null {
  const line = card.simulatorModel;
  if (!line) return null;
  return {
    id: APPLE_PLAN_SIM_MODEL_QUESTION_ID,
    header: "Simulator",
    question: "Simulator model",
    allowsFreeform: false,
    options: line.choices.map((model) => ({ label: model.label, value: model.id, recommended: model.id === line.current?.id })),
  };
}

/**
 * Saves the model picked on a card's simulator line as this project's
 * (`sim_model`), whatever "Use this next time" says (that is about the
 * place). Only a model the brain itself put on that card is saved. No answer
 * (an older client) saves nothing; an id the card never offered, or a failed
 * write, saves nothing and leaves a line. Never fails the answer: the pick
 * still runs, and the model is asked again next time.
 */
export function saveSimulatorModelPick(input: {
  prefs: Pick<ApplePlanPrefsStore, "setPreference">;
  projectId: string;
  line: ApplePlanSimulatorModel;
  modelId: string;
}): void {
  const modelId = input.modelId.trim();
  if (!modelId) return;
  const dropped = (reason: "not_on_card" | "write_failed", error?: unknown) => captureProblem("Apple plan card's simulator model pick was not saved", {
    level: "warning",
    handled: true,
    fingerprint: ["apple", "plan_sim_model_pick_dropped", reason],
    tags: { area: "apple_plan", reason },
    extra: { modelId, ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}) },
  });
  const model = input.line.choices.find((entry) => entry.id === modelId);
  if (!model) {
    dropped("not_on_card");
    return;
  }
  try {
    input.prefs.setPreference(
      { projectId: input.projectId, laneId: null, slot: "sim_model", value: model.id, label: model.label },
      { writer: "plan-ask-card" },
    );
  } catch (error) {
    dropped("write_failed", error);
  }
}
