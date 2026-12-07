/**
 * Background lane setup, read the same way everywhere: the Work row and chat
 * header pills, the Lanes tab, the agent's first-turn notice, the failure
 * notice and `daex lanes setup status`.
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
  /** When the background phase began (the blocking boundary), ISO. */
  startedAt: string | null;
  templateName: string | null;
};

const FINISHED = new Set<LaneEnvInitStep["status"]>(["completed", "failed", "skipped"]);

export function backgroundSetupSteps(steps: readonly LaneEnvInitStep[] | null | undefined): LaneEnvInitStep[] {
  return (steps ?? []).filter((step) => step.phase === "background");
}

/**
 * Where a lane's background setup is, from its steps; null when the run has no
 * background steps or they have not started (blocking steps still run).
 */
export function summarizeBackgroundSetup(
  progress: Pick<LaneEnvInitProgress, "steps"> & Partial<Pick<LaneEnvInitProgress, "backgroundStatus" | "blockingDoneAt" | "templateName">> | null | undefined,
): LaneBackgroundSetupSummary | null {
  if (!progress) return null;
  const steps = backgroundSetupSteps(progress.steps);
  if (steps.length === 0) return null;
  // A launch card's steps carry no run fields: every blocking step done is the boundary.
  const blockingDone = Boolean(progress.blockingDoneAt)
    || (progress.steps ?? []).every((step) => step.phase === "background" || step.status === "completed");
  if (!blockingDone) return null;
  const failed = steps.find((step) => step.status === "failed") ?? null;
  const status = progress.backgroundStatus;
  const state: LaneBackgroundSetupSummary["state"] = failed || status === "failed"
    ? "failed"
    : status === "completed" || steps.every((step) => step.status === "completed")
      ? "completed"
      : "running";
  return {
    state,
    done: steps.filter((step) => FINISHED.has(step.status)).length,
    total: steps.length,
    current: steps.find((step) => step.status === "running") ?? null,
    failed,
    startedAt: progress.blockingDoneAt ?? steps.find((step) => step.startedAt)?.startedAt ?? null,
    templateName: progress.templateName?.trim() || null,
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
