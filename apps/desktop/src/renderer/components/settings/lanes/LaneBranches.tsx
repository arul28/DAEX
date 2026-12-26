import type { ProjectLaneHealth } from "../../../../shared/types/projectHealth";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { laneNotSelectableReason } from "./laneListModel";

export type BranchTone = "running" | "work" | "ready" | "done";

/** The most branches the picture draws; the rest are in the list below it. */
const MAX_BRANCHES = 10;
/** Done lanes keep at least this many places, since they are what the picture is for. */
const DONE_PLACES = 3;

const TONE_WORDS: Record<BranchTone, string> = {
  running: "running",
  work: "with unsaved work",
  ready: "in use",
  done: "safe to archive",
};
const TONE_ORDER: readonly BranchTone[] = ["running", "work", "ready", "done"];

export function branchTone(lane: ProjectLaneHealth): BranchTone {
  if (lane.runningSessions > 0) return "running";
  if (lane.dirty || (lane.unpushedCommits ?? 0) > 0) return "work";
  return lane.stale && laneNotSelectableReason(lane) == null ? "done" : "ready";
}

function branchState(lane: ProjectLaneHealth, tone: BranchTone): string {
  if (tone === "running") return "Running";
  if (lane.dirty) return lane.changedFileCount ? `${lane.changedFileCount} changed` : "Changes";
  if ((lane.unpushedCommits ?? 0) > 0) return `${lane.unpushedCommits} not pushed`;
  if (lane.stale === "pr-merged") return "Merged";
  if (lane.stale === "pr-closed") return "Closed";
  const days = lane.lastActivityAt ? Math.floor((Date.now() - Date.parse(lane.lastActivityAt)) / 86_400_000) : null;
  if (days == null || Number.isNaN(days) || days < 1) return "Used today";
  return days === 1 ? "Used yesterday" : `Used ${days} days ago`;
}

/** The lanes to draw: running first, then unsaved work, then the rest, with room kept for done ones. */
function pickBranches(lanes: readonly ProjectLaneHealth[]): ProjectLaneHealth[] {
  if (lanes.length <= MAX_BRANCHES) return [...lanes].sort((a, b) => TONE_ORDER.indexOf(branchTone(a)) - TONE_ORDER.indexOf(branchTone(b)));
  const of = (tone: BranchTone) => lanes.filter((lane) => branchTone(lane) === tone);
  const done = of("done");
  const live = [...of("running"), ...of("work"), ...of("ready")].slice(0, MAX_BRANCHES - Math.min(DONE_PLACES, done.length));
  return [...live, ...done.slice(0, MAX_BRANCHES - live.length)];
}

/**
 * The project's lanes as branches off main. Click one to open it. A gray one
 * is done: archiving it loses nothing.
 */
export function LaneBranches({
  lanes,
  mainName,
  onOpen,
  onShowAll,
}: {
  /** Every lane but the main checkout. */
  lanes: readonly ProjectLaneHealth[];
  mainName: string;
  onOpen: (laneId: string) => void;
  onShowAll: () => void;
}) {
  const shown = pickBranches(lanes);
  const up = shown.filter((_, index) => index % 2 === 0);
  const down = shown.filter((_, index) => index % 2 === 1);
  const counts = TONE_ORDER.map((tone) => ({ tone, count: lanes.filter((lane) => branchTone(lane) === tone).length })).filter((entry) => entry.count > 0);
  const side = (list: readonly ProjectLaneHealth[], direction: "up" | "down") => (
    <ul className="ade-br-side" data-side={direction}>
      {list.map((lane) => {
        const tone = branchTone(lane);
        const name = laneDisplayName(lane);
        const state = branchState(lane, tone);
        return (
          <li key={lane.laneId}>
            <button type="button" className="ade-br" data-tone={tone} title={`Open ${name}`} onClick={() => onOpen(lane.laneId)}>
              <svg width="38" height="46" viewBox="0 0 38 46" aria-hidden>
                <path d={direction === "up" ? "M4 46C20 46 14 10 31 10" : "M4 0C20 0 14 36 31 36"} />
                <circle className="ade-br-root" cx="4" cy={direction === "up" ? 47.5 : -1.5} r="3.5" />
                <circle className="ade-br-tip" cx="32" cy={direction === "up" ? 10 : 36} r="5" />
              </svg>
              <span className="ade-br-text">
                <span className="ade-br-name" data-ph-mask="">{name}</span>
                <span className="ade-br-state">{state}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
  return (
    <div className="ade-lead-stage ade-br-stage">
      {side(up, "up")}
      <div className="ade-br-main"><span>{mainName}</span></div>
      {side(down, "down")}
      <div className="ade-br-legend">
        {counts.map(({ tone, count }) => (
          <span key={tone} className="ade-br-key" data-tone={tone}><i aria-hidden />{count} {TONE_WORDS[tone]}</span>
        ))}
        {lanes.length > shown.length ? (
          <button type="button" className="ade-modern-btn" data-variant="link" onClick={onShowAll}>Show all {lanes.length}</button>
        ) : null}
      </div>
    </div>
  );
}
