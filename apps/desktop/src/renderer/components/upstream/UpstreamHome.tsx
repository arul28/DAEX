import { Fragment, memo, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CaretRight, GitMerge, Pulse, SquaresFour } from "@phosphor-icons/react";
import type { CloudUpstreamHome, CloudUpstreamIssue, CloudUpstreamProject, CloudUpstreamTask } from "../../../../../account-directory/src/cloud/contract";
import { relativeWhen } from "../../lib/format";
import { localDayKey } from "../../lib/localDay";
import { openExternalUrl } from "../../lib/openExternal";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { FitList } from "../home/HomeFitList";
import { GitHubIssueStateIcon } from "../lanes/githubBrand";
import { PrStateGlyph } from "../terminals/LanePrBadge";
import { WelcomeCardHead } from "../projects/ProjectWelcomeSidePanels";
import ContributionSkyline, { ContributionSkylineToggle, type ContributionDay } from "../ui/ContributionSkyline";
import { Dialog } from "../ui/dialog";
import { IssueTitleText } from "../issues/IssueTitleText";
import { UpstreamHero } from "./UpstreamHero";
import { UpstreamAddLink, UpstreamCard, UpstreamCreditsPill, UpstreamProjectAvatar } from "./upstreamParts";
import { UpstreamTaskRow } from "./UpstreamTaskRow";
import { UPSTREAM_TASKS_ROUTE, upstreamIssueKey, upstreamIssueRoute } from "../../../shared/upstreamRoutes";
import {
  isUpstreamTaskOpen,
  startableUpstreamIssues,
  suggestedUpstreamIssues,
  upstreamTaskRoute,
  upstreamTaskWaitsForMerge,
  useReadWhenTasksMove,
  useUpstreamTasks,
  type UpstreamTaskView,
} from "./upstreamTaskState";
import "../projects/ProjectWelcomePage.css";
import "../usage/usageSurfaces.css";

type ProjectsByRepo = ReadonlyMap<string, CloudUpstreamProject>;

/** Issues that "Working now" offers while nothing works. */
const PICKS = 4;
/** This many contributions in a day make a full block; one makes a low one. */
const BUSY_DAY = 4;
/** Projects that "Merged" names; "See all" has the rest. */
const HELPED = 3;

/**
 * The start page, in the way of the Home page: the otter and its answers on the
 * picture, and beside and below them the widgets with what this person gave.
 */
export function UpstreamHome({ home, onTasksMoved }: { home: CloudUpstreamHome; onTasksMoved: () => void }) {
  const tasks = useUpstreamTasks(home.tasks);
  useReadWhenTasksMove(tasks, onTasksMoved);
  const issues = useMemo(() => startableUpstreamIssues(home), [home]);
  const projects = useMemo(() => new Map(home.projects.map((project) => [project.repo, project])), [home.projects]);
  const active = tasks.filter((view) => isUpstreamTaskOpen(view.state) && !upstreamTaskWaitsForMerge(view.state));
  // A start that failed did no work.
  const worked = useMemo(() => home.tasks.filter((task) => task.launch !== "failed"), [home.tasks]);

  return (
    <div className="up-home">
      <div className="up-home-top">
        <UpstreamCreditsPill variant="header" />
        <UpstreamAddLink />
      </div>
      <UpstreamHero home={home} tasks={tasks} issues={issues} />
      <UpstreamCard className="ade-home-card up-working" label="Working now">
        <WelcomeCardHead icon={Pulse} title="Working now" count={active.length || null} />
        <div className="kit-card-body" data-flush="true">
          {active.length ? <ActiveTasks tasks={active} projects={projects} /> : null}
          {active.length < 2 ? <QuickTasks issues={issues} projects={projects} waiting={home.waiting.length > 0} taken={home.issues.length > 0} active={active.length > 0} /> : null}
        </div>
      </UpstreamCard>
      <Merged tasks={tasks} projects={projects} />
      <Contributions tasks={worked} />
    </div>
  );
}

// ── Working now ────────────────────────────────────────────────────

function ActiveTasks({ tasks, projects }: { tasks: UpstreamTaskView[]; projects: ProjectsByRepo }) {
  const rows = tasks.map((view) => <UpstreamTaskRow key={view.task.laneId} view={view} project={projects.get(view.task.repo)?.name ?? view.task.repo} />);
  // One task leaves room for the quick ones below it.
  if (rows.length === 1) return <div role="list" aria-label="Your active tasks">{rows}</div>;
  return <FitList ariaLabel="Your active tasks" more={{ dialog: { title: "Working now", render: () => rows } }}>{rows}</FitList>;
}

/** Nothing works, or one task: a few to pick up at once, and the way to all of them. */
function QuickTasks({ issues, projects, waiting, taken, active }: { issues: CloudUpstreamIssue[]; projects: ProjectsByRepo; waiting: boolean; taken: boolean; active: boolean }) {
  const navigate = useNavigate();
  // One draw for each visit: a new read of the page does not change the offer under the pointer.
  const [seed] = useState(() => Math.random());
  const picks = useMemo(() => suggestedUpstreamIssues(issues, PICKS, seed), [issues, seed]);
  return (
    <>
      <p className="up-note" data-below={active || undefined}>
        {active ? null : <><b>No active work.</b>{" "}</>}
        {picks.length ? (active ? "Pick up another:" : "Pick one up:") : waiting ? "Waiting for GitHub…" : taken ? "Every task is taken right now." : "Nothing is open right now."}
      </p>
      <FitList ariaLabel="Tasks to pick up">
        {picks.map((issue) => {
          const project = projects.get(issue.repo);
          return (
            <button key={upstreamIssueKey(issue)} type="button" role="listitem" className="kit-row ade-welcome-item up-item up-pick" title={issue.title} onClick={() => navigate(upstreamIssueRoute(issue))}>
              {projects.size > 1 && project ? <UpstreamProjectAvatar project={project} size={24} /> : <GitHubIssueStateIcon state="open" size={15} />}
              <span className="ade-welcome-item-text">
                <span className="ade-welcome-item-title"><IssueTitleText>{issue.title}</IssueTitleText></span>
                <span className="ade-welcome-item-sub">{project?.name ?? issue.repo} #{issue.number}</span>
              </span>
            </button>
          );
        })}
      </FitList>
      <button type="button" className="kit-btn up-browse-all" onClick={() => navigate(UPSTREAM_TASKS_ROUTE)}>
        {issues.length > picks.length ? `See all ${issues.length} tasks` : "See all tasks"}
      </button>
    </>
  );
}

// ── Merged ─────────────────────────────────────────────────────────

/** What the person's pull requests came to, and the ones that a project still has to answer. */
function Merged({ tasks, projects }: { tasks: UpstreamTaskView[]; projects: ProjectsByRepo }) {
  const navigate = useNavigate();
  const [all, setAll] = useState(false);
  const finished = tasks
    .flatMap((view) => (view.task.pull && !isUpstreamTaskOpen(view.state) ? [{ view, task: view.task, pull: view.task.pull }] : []))
    .sort((a, b) => (b.pull.closedAt ?? b.task.startedAt) - (a.pull.closedAt ?? a.task.startedAt));
  const waiting = tasks.filter((view) => upstreamTaskWaitsForMerge(view.state));
  const merged = finished.filter(({ pull }) => pull.state === "merged");
  const counts = new Map<string, number>();
  for (const { task } of merged) counts.set(task.repo, (counts.get(task.repo) ?? 0) + 1);
  const helped = [...counts].sort((a, b) => b[1] - a[1]);
  const waitingRows = waiting.map((view) => <UpstreamTaskRow key={view.task.laneId} view={view} project={`${projects.get(view.task.repo)?.name ?? view.task.repo} #${view.task.number}`} />);

  return (
    <UpstreamCard className="ade-home-card up-merged" label="Merged">
      <WelcomeCardHead icon={GitMerge} title="Merged" action={finished.length || waiting.length ? { label: "See all", onClick: () => setAll(true) } : null} />
      {merged.length ? (
        <>
        <div className="kit-card-body">
          <p className="up-total">
            <b className="kit-num">{merged.length.toLocaleString("en-US")}</b>
            pull {merged.length === 1 ? "request" : "requests"}
          </p>
          <ul className="up-helped" aria-label="Merged by project">
            {helped.slice(0, HELPED).map(([repo, count]) => {
              const project = projects.get(repo);
              return (
                <li key={repo}>
                  {project ? <UpstreamProjectAvatar project={project} size={22} /> : null}
                  <span>{project?.name ?? repo}</span>
                  <b className="kit-num">{count.toLocaleString("en-US")}</b>
                </li>
              );
            })}
          </ul>
        </div>
        {waiting.length ? (
          <div className="up-merged-waiting-section">
            <button type="button" className="kit-row up-waiting" onClick={() => setAll(true)}>
              <PrStateGlyph state="open" color="var(--pr-open)" size={14} />
              <span><b className="kit-num">{waiting.length.toLocaleString("en-US")}</b> waiting for merge</span>
              <CaretRight size={12} aria-hidden />
            </button>
          </div>
        ) : null}
        </>
      ) : waiting.length ? (
        <>
          <div className="up-merged-none">
            <b>Nothing merged yet</b>
          </div>
          <div className="up-merged-waiting-section up-merged-waiting-list">
            <div className="up-merged-subhead">
              <PrStateGlyph state="open" color="var(--pr-open)" size={13} />
              <span>Waiting for merge</span>
              <span className="up-merged-subcount kit-num">{waiting.length.toLocaleString("en-US")}</span>
            </div>
            <FitList ariaLabel="Waiting for merge" more={{ dialog: { title: "Waiting for merge", render: () => waitingRows } }}>{waitingRows}</FitList>
          </div>
        </>
      ) : (
        <div className="ade-home-empty up-nothing">
          <p><b>Nothing merged yet</b>Your merged pull requests and the projects that you helped show here.</p>
        </div>
      )}
      <Dialog open={all} onOpenChange={setAll} title="Your pull requests" width={560} maxHeight="78vh">
        {waiting.length ? (
          <>
            <p className="up-note"><b>Waiting for merge</b></p>
            <div className="ade-fit-dialog" role="list" aria-label="Waiting for merge">{waitingRows}</div>
            {finished.length ? <p className="up-note" data-below="true"><b>Finished</b></p> : null}
          </>
        ) : null}
        {finished.length ? (
          <div className="ade-fit-dialog" role="list" aria-label="Finished">
            {finished.map(({ view, task, pull }) => (
              <button
                key={task.laneId}
                type="button"
                role="listitem"
                className="kit-row ade-welcome-item"
                // A deleted computer took the chat with it: the pull request is what stays.
                title={view.chat ? `Open the chat: ${task.title}` : `Open pull request #${pull.number} on GitHub`}
                onClick={() => (view.chat ? navigate(upstreamTaskRoute(view)) : openExternalUrl(pull.url))}
              >
                <span className="ade-welcome-item-glyph"><PrStateGlyph state={pull.state} color={`var(--pr-${pull.state})`} size={14} /></span>
                <span className="ade-welcome-item-text">
                  <span className="ade-welcome-item-title"><IssueTitleText>{task.title}</IssueTitleText></span>
                  <span className="ade-welcome-item-sub">{projects.get(task.repo)?.name ?? task.repo} #{task.number}</span>
                </span>
                <span className="ade-welcome-item-state">
                  {pull.state === "merged" ? "Merged" : "Closed"} {pull.closedAt ? relativeWhen(new Date(pull.closedAt).toISOString()) : ""}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </Dialog>
    </UpstreamCard>
  );
}

// ── Contributions ──────────────────────────────────────────────────

/** What a day counts, as on the new-chat page: the tasks started, and what got merged. */
function contributionDays(tasks: readonly CloudUpstreamTask[]): ContributionDay[] {
  const days = new Map<string, { started: number; merged: number }>();
  const add = (at: number, what: "started" | "merged") => {
    const key = localDayKey(new Date(at));
    const day = days.get(key) ?? { started: 0, merged: 0 };
    day[what] += 1;
    days.set(key, day);
  };
  for (const task of tasks) {
    add(task.startedAt, "started");
    if (task.pull?.state === "merged") add(task.pull.closedAt ?? task.startedAt, "merged");
  }
  return [...days].map(([date, { started, merged }]) => ({
    date,
    count: started + merged,
    detail: [
      started ? `${started} ${started === 1 ? "task" : "tasks"} started` : null,
      merged ? `${merged} merged` : null,
    ].filter(Boolean).join(" · "),
  }));
}

/** The new-chat page's chart and its line of totals, about this person's Upstream work. */
const Contributions = memo(function Contributions({ tasks }: { tasks: CloudUpstreamTask[] }) {
  const visible = useDocumentVisible();
  const [view, setView] = useState<"2d" | "3d">("3d");
  const days = useMemo(() => contributionDays(tasks), [tasks]);
  const any = days.length > 0;
  const totals: Array<[count: number, what: string]> = [
    [tasks.length, "task"],
    [tasks.filter((task) => task.pull).length, "pull request"],
    [days.length, "active day"],
  ];
  return (
    <UpstreamCard className="ade-home-card up-contributions" label="Contributions">
      <WelcomeCardHead icon={SquaresFour} title="Contributions">
        {any ? <ContributionSkylineToggle className="up-chart-view" view={view} onChange={setView} /> : null}
      </WelcomeCardHead>
      <div className="kit-card-body">
        <ContributionSkyline
          data={days}
          view={view}
          onViewChange={setView}
          showToggle={false}
          showStats={false}
          showLegend={false}
          unit="contribution"
          busyFloor={BUSY_DAY}
          paused={!visible}
        />
        {any ? (
          <div className="usage-activity-foot up-chart-foot">
            <span className="usage-activity-foot-line">
              {totals.map(([count, what], index) => (
                <Fragment key={what}>
                  {index ? " · " : null}
                  <b>{count.toLocaleString("en-US")}</b> {what}{count === 1 ? "" : "s"}
                </Fragment>
              ))}
            </span>
          </div>
        ) : (
          <div className="up-chart-foot up-chart-empty">
            <p><b>Your map is empty.</b> Your first task puts the first block on it.</p>
          </div>
        )}
      </div>
    </UpstreamCard>
  );
});
