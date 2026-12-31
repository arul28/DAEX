import React from "react";
import type { ChatLaunchMilestone } from "../../../../shared/chatLaunch";
import type { ChatLaunchStageStatus } from "../../../../shared/types";
import { cn } from "../../ui/cn";
import "../../remoteTargets/cloudBrand.css";

/**
 * The segmented launch progress rail: one segment per stage, shared by the
 * in-thread setup card and the Launches slide-out rows.
 *
 * Compositor-only by construction. A segment's fill is a full-width bar scaled
 * with `transform: scaleX()` from the left edge (checkout's real percent, or
 * 0/1 for everything else), and the running segment's sheen is a small bar
 * translated across with a CSS keyframe (`ade-launch-rail-sheen` in
 * index.css). Nothing animates width, left or background-position, and no
 * JavaScript runs per frame; `prefers-reduced-motion` stops the sheen.
 *
 * Memoized on what it draws: the setup card and the slide-out derive their
 * segments (`launchRailStages`) on each render, so the arrays are compared by
 * id, status and percent, and the rail re-renders only when one of them moved.
 */

/** What the rail reads of a step: a launch's stage or an ADE Cloud job's step. */
export type LaunchRailStage = { id: string; status: ChatLaunchStageStatus; percent?: number | null };

/**
 * A launch's segments: one per milestone, so the rail matches the rows. An
 * environment that goes on in the background reads as over: nothing waits for it.
 */
export function launchRailStages(milestones: readonly ChatLaunchMilestone[]): LaunchRailStage[] {
  return milestones.map(({ id, status, progress, background }) => ({ id, status: background ? "done" : status, percent: progress }));
}

function sameRail(a: LaunchProgressRailProps, b: LaunchProgressRailProps): boolean {
  return a.className === b.className && a.cloud === b.cloud
    && (a.stages === b.stages || (a.stages.length === b.stages.length && a.stages.every((stage, index) => {
      const other = b.stages[index]!;
      return stage.id === other.id && stage.status === other.status && fillScale(stage) === fillScale(other);
    })));
}

function fillScale(stage: LaunchRailStage): number {
  switch (stage.status) {
    case "done":
    case "warning":
    case "failed":
    case "skipped":
      return 1;
    case "running":
      return stage.percent != null ? Math.max(0.04, Math.min(1, stage.percent / 100)) : 0;
    default:
      return 0;
  }
}

const FILL_TONE: Record<ChatLaunchStageStatus, string> = {
  done: "bg-emerald-400/70",
  warning: "bg-amber-300/70",
  failed: "bg-amber-400/80",
  skipped: "bg-fg/[0.14]",
  running: "bg-violet-400/80",
  pending: "bg-transparent",
};

const TRACK_TONE: Record<ChatLaunchStageStatus, string> = {
  done: "bg-emerald-400/20",
  warning: "bg-amber-300/20",
  failed: "bg-amber-400/20",
  skipped: "bg-fg/[0.06]",
  running: "bg-violet-400/[0.16]",
  pending: "bg-fg/[0.07]",
};

type LaunchProgressRailProps = {
  stages: readonly LaunchRailStage[];
  className?: string;
  /** An ADE Cloud launch: the running step is the Night sky blue (cloudBrand.css). */
  cloud?: boolean;
};

export const LaunchProgressRail = React.memo(function LaunchProgressRail({
  stages,
  className,
  cloud = false,
}: LaunchProgressRailProps) {
  return (
    <div className={cn("flex w-full gap-[3px]", className)} aria-hidden data-testid="launch-rail">
      {stages.map((stage) => (
        <span
          key={stage.id}
          data-stage-status={stage.status}
          className={cn(
            "relative h-[3px] min-w-0 flex-1 overflow-hidden rounded-full transition-colors duration-300",
            cloud && stage.status === "running" ? "adec-rail-track" : TRACK_TONE[stage.status],
          )}
        >
          <span
            className={cn(
              "absolute inset-0 origin-left rounded-full transition-[transform,background-color] duration-300 ease-out",
              cloud && stage.status === "running" ? "adec-rail-fill" : FILL_TONE[stage.status],
            )}
            style={{ transform: `scaleX(${fillScale(stage)})` }}
          />
          {stage.status === "running" ? <span className="ade-launch-rail-sheen" data-launch-rail-sheen /> : null}
        </span>
      ))}
    </div>
  );
}, sameRail);
