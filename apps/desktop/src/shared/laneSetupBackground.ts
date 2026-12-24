/**
 * Background lane setup, read the same way everywhere: the Work row, composer
 * and Lanes tab pills, the agent's first-turn notice, the failure notice and
 * `daex lanes setup wait --blocking-only`.
 */

import type { LaneEnvInitProgress, LaneEnvInitStep } from "./types/config";

export type LaneBackgroundSetupSummary = {
  state: "running" | "failed" | "completed";
  /** Background steps finished (completed, failed or skipped). */
  done: number;
  total: number;
  /** The background step running now (the first of a group), when one is. */
  current: LaneEnvInitStep | null;
  /** The first background step that failed. */
  failed: LaneEnvInitStep | null;
  /** When the first background step began, ISO. */
  startedAt: string | null;
};

const FINISHED = new Set<LaneEnvInitStep["status"]>(["completed", "failed", "skipped"]);

/** The step a finished setup failed at, in words. Null also when none failed: its lane is being deleted or archived, which stops the setup. */
export function laneSetupFailure(progress: Pick<LaneEnvInitProgress, "overallStatus" | "steps">): string | null {
  const step = progress.overallStatus === "failed" ? progress.steps.find((entry) => entry.status === "failed") : undefined;
  return step ? `${step.label}: ${step.error ?? "failed"}` : null;
}

export function backgroundSetupSteps(steps: readonly LaneEnvInitStep[] | null | undefined): LaneEnvInitStep[] {
  return (steps ?? []).filter((step) => step.phase === "background");
}

/**
 * Every blocking step ran: the lane is usable and an agent may start. The run
 * records the moment (`blockingDoneAt`); a launch card's steps carry no run
 * fields, so without it every non-background step completed is the boundary.
 */
export function blockingSetupDone(
  steps: ReadonlyArray<{ phase?: unknown; status?: unknown }> | null | undefined,
  blockingDoneAt?: string | null,
): boolean {
  if (blockingDoneAt) return true;
  return (steps ?? []).every((step) => step.phase === "background" || step.status === "completed");
}

/**
 * Where a lane's background setup is, from its steps; null when there are no
 * background steps or the blocking steps still run.
 */
export function summarizeBackgroundSetup(steps: readonly LaneEnvInitStep[] | null | undefined): LaneBackgroundSetupSummary | null {
  const background = backgroundSetupSteps(steps);
  if (background.length === 0 || !blockingSetupDone(steps)) return null;
  const failed = background.find((step) => step.status === "failed") ?? null;
  return {
    state: failed ? "failed" : background.every((step) => step.status === "completed") ? "completed" : "running",
    done: background.filter((step) => FINISHED.has(step.status)).length,
    total: background.length,
    current: background.find((step) => step.status === "running") ?? null,
    failed,
    startedAt: background.find((step) => step.startedAt)?.startedAt ?? null,
  };
}

function stepLine(step: LaneEnvInitStep): string {
  return `${step.label} (${step.status})`;
}

/**
 * The hidden first-turn block an agent gets when it starts while background
 * setup steps still run (or already failed). The person sees only their prompt.
 */
export function buildLaneSetupNotice(progress: LaneEnvInitProgress): string | null {
  const steps = backgroundSetupSteps(progress.steps).filter((step) => step.status !== "completed");
  if (steps.length === 0) return null;
  const template = progress.templateName?.trim() ? `Lane template '${progress.templateName.trim()}'` : "This lane's setup";
  const failed = steps.filter((step) => step.status === "failed");
  return [
    "<daex-lane-setup>",
    failed.length > 0
      ? `${template} failed a background setup step: ${failed.map(stepLine).join(", ")}.${failed[0]?.error ? ` Error: ${failed[0].error.slice(0, 400)}` : ""}`
      : `${template} is still running background setup steps: ${steps.map(stepLine).join(", ")}.`,
    "You can read and edit code freely. Before running builds, tests or typechecks, check or wait with `daex lanes setup wait` (or `daex lanes setup status`).",
    "</daex-lane-setup>",
  ].join("\n");
}

/** The notice sent to a chat whose agent already runs when a background step fails. Null when nothing failed. */
export function buildLaneSetupFailureNotice(progress: LaneEnvInitProgress): { text: string; displayText: string } | null {
  const failed = backgroundSetupSteps(progress.steps).find((step) => step.status === "failed");
  if (!failed) return null;
  const error = failed.error?.trim() ? failed.error.trim().slice(0, 600) : "it failed";
  return {
    displayText: `Lane setup failed in the background: ${failed.label}`,
    text: [
      "<daex-lane-setup>",
      `A background setup step of this lane failed after you started: ${failed.label}. ${error}`,
      "Builds, tests or typechecks that need it may fail until it is fixed. Run `daex lanes setup status` for details; fix it or tell the user.",
      "</daex-lane-setup>",
    ].join("\n"),
  };
}
