import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useNavigate } from "react-router-dom";
import { CircleNotch, MagnifyingGlass, Shuffle } from "@phosphor-icons/react";
import type { CloudUpstreamHome, CloudUpstreamIssue } from "../../../../../account-directory/src/cloud/contract";
import { GitHubIssueRowContent } from "../issues/GitHubIssueRow";
import { ANY_ISSUE, IssueFilterSelect } from "../issues/IssueFilterSelect";
import { GitHubIssueStateIcon } from "../lanes/githubBrand";
import { useLatestCallback } from "../../lib/stableIdentity";
import { cn } from "../ui/cn";
import { UpstreamIssue } from "./UpstreamIssue";
import { UpstreamBack, UpstreamCard, UpstreamTitle, upstreamTakenText } from "./upstreamParts";
import { UPSTREAM_ROUTE, UPSTREAM_TASKS_ROUTE, upstreamIssueRoute, type UpstreamIssueRef } from "../../../shared/upstreamRoutes";
import { randomUpstreamIssue, startableUpstreamIssues } from "./upstreamTaskState";

const NO_FILTER = { project: ANY_ISSUE, label: ANY_ISSUE, assignee: ANY_ISSUE, milestone: ANY_ISSUE };
type Filter = typeof NO_FILTER;

const same = (a: UpstreamIssueRef | null, b: UpstreamIssueRef) => a?.repo === b.repo && a.number === b.number;
const keyOf = (issue: UpstreamIssueRef) => `${issue.repo}#${issue.number}`;
/** A row before it was measured: a title of one line. */
const ROW_HEIGHT = 50;

/**
 * The open issues, in the layout of the GitHub Issues pane: the list, and
 * beside it the issue with what starts it. A narrow page shows one of them.
 */
export function UpstreamBrowse({ home, target }: { home: CloudUpstreamHome | null; target: UpstreamIssueRef | null }) {
  const navigate = useNavigate();
  const [words, setWords] = useState("");
  const query = useDeferredValue(words.trim().toLowerCase());
  const startable = useMemo(() => new Set(home ? startableUpstreamIssues(home) : []), [home]);
  const names = useMemo(() => projectNames(home), [home]);
  const [filter, setFilter] = useState(NO_FILTER);
  const options = useMemo(() => filterOptions(home), [home]);
  const issues = useMemo(() => (home?.issues ?? [])
    .filter((issue) => passes(filter, issue))
    .filter((issue) => matches(query, `#${issue.number}`, issue.title, issue.excerpt, issue.repo, issue.author.login, ...issue.labels.map((label) => label.name)))
    // What nobody has yet comes first, then the newest.
    .sort((a, b) => Number(startable.has(b)) - Number(startable.has(a)) || b.createdAt - a.createdAt), [filter, home, query, startable]);
  // With no issue in the route the first one shows, and stays: a new read of the list does not put another one under the eye.
  const [last, setLast] = useState<UpstreamIssueRef | null>(null);
  const shown = target ?? issues.find((issue) => same(last, issue)) ?? issues[0] ?? null;
  if (shown && !same(last, shown)) setLast({ repo: shown.repo, number: shown.number });
  const started = shown ? home?.tasks.find((task) => same(shown, task) && task.pull?.state !== "closed") ?? null : null;

  // From one issue to the next, Back still leaves the list.
  const open = useLatestCallback((issue: UpstreamIssueRef) => navigate(upstreamIssueRoute(issue), { replace: target != null }));
  const viewAll = useLatestCallback(() => navigate(UPSTREAM_TASKS_ROUTE, { replace: true }));
  // The draw keeps to the filters: "a random one" of the bugs, or of one project.
  const drawable = useMemo(() => issues.filter((issue) => startable.has(issue)), [issues, startable]);
  const [draw, setDraw] = useState(0);
  const pickRandom = () => {
    const issue = randomUpstreamIssue(drawable, shown);
    if (!issue) return;
    setDraw((value) => value + 1);
    open(issue);
  };

  const select = (key: keyof Filter, label: string) => (
    <IssueFilterSelect label={label} value={filter[key]} options={options[key]} onChange={(value) => setFilter((current) => ({ ...current, [key]: value }))} />
  );

  return (
    <div className="up-page" data-issue={target ? "true" : undefined}>
      <UpstreamBack to={UPSTREAM_ROUTE} />
      <UpstreamCard className="up-browse" label="Open issues">
        <div className="up-browse-list">
          <div className="flex shrink-0 flex-col gap-2 border-b border-[color:var(--kit-rule)] p-3">
            <label className="flex h-8 items-center gap-2 rounded-md border border-[color:var(--kit-rule)] px-2 text-[12px] focus-within:border-[color:var(--color-accent)]">
              <MagnifyingGlass size={13} className="shrink-0 text-[color:var(--kit-text-3)]" />
              <input
                className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-[color:var(--kit-text-3)]"
                placeholder="Filter issues…"
                aria-label="Filter issues"
                value={words}
                onChange={(event) => setWords(event.target.value)}
              />
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              {select("project", "Project")}
              {select("label", "Label")}
              {select("assignee", "Assignee")}
              {select("milestone", "Milestone")}
              <button type="button" className="kit-btn up-random" data-size="sm" disabled={!drawable.length} onClick={pickRandom}>
                <Shuffle size={13} aria-hidden /> Pick a random one
              </button>
            </div>
          </div>
          {issues.length ? <IssueList issues={issues} startable={startable} names={names} shown={shown} draw={draw} onOpen={open} /> : (
            <div className="p-[18px] text-[12px] text-[color:var(--kit-text-3)]" role="status">
              {home && !home.waiting.length ? (home.issues.length ? "No issues match." : "No open issues.") : <span className="flex items-center gap-2"><CircleNotch size={13} className="animate-spin" /> Loading issues…</span>}
            </div>
          )}
        </div>
        <div className="up-browse-issue">
          {shown ? <UpstreamIssue key={keyOf(shown)} repo={shown.repo} number={shown.number} started={started} onViewAll={viewAll} /> : null}
        </div>
      </UpstreamCard>
    </div>
  );
}

/** The project's name for its rows, only when there is more than one project. Two with one name show their owners. */
function projectNames(home: CloudUpstreamHome | null): Map<string, string> {
  const projects = home?.projects ?? [];
  if (projects.length < 2) return new Map();
  const count = (name: string) => projects.filter((project) => project.name === name).length;
  return new Map(projects.map((project) => [project.repo, count(project.name) > 1 ? project.repo : project.name]));
}

/** The values the filters offer. A filter that would change nothing is left out. */
function filterOptions(home: CloudUpstreamHome | null): Record<keyof Filter, string[]> {
  const issues = home?.issues ?? [];
  const sorted = (values: string[]) => [...new Set(values)].sort((a, b) => a.localeCompare(b));
  const projects = sorted(issues.map((issue) => issue.repo));
  return {
    project: projects.length > 1 ? projects : [],
    label: sorted(issues.flatMap((issue) => issue.labels.map((label) => label.name))),
    assignee: sorted(issues.flatMap((issue) => issue.assignees.map((person) => person.login))),
    milestone: sorted(issues.flatMap((issue) => issue.milestone ?? [])),
  };
}

function passes(filter: Filter, issue: CloudUpstreamIssue): boolean {
  return (filter.project === ANY_ISSUE || issue.repo === filter.project)
    && (filter.label === ANY_ISSUE || issue.labels.some((label) => label.name === filter.label))
    && (filter.assignee === ANY_ISSUE || issue.assignees.some((person) => person.login === filter.assignee))
    && (filter.milestone === ANY_ISSUE || issue.milestone === filter.milestone);
}

function matches(query: string, ...texts: string[]): boolean {
  if (!query) return true;
  const text = texts.join("\n").toLowerCase();
  return query.split(/\s+/).every((word) => text.includes(word));
}

/** The rows on screen only: many projects have hundreds of issues. */
function IssueList({ issues, startable, names, shown, draw, onOpen }: {
  issues: CloudUpstreamIssue[];
  startable: ReadonlySet<CloudUpstreamIssue>;
  names: ReadonlyMap<string, string>;
  shown: UpstreamIssueRef | null;
  /** Counts the random draws. */
  draw: number;
  onOpen: (issue: UpstreamIssueRef) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const list = useVirtualizer({
    count: issues.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: (index) => (issues[index] ? keyOf(issues[index]) : index),
    initialRect: { width: 0, height: 720 },
    overscan: 8,
    paddingStart: 6,
    paddingEnd: 6,
  });
  const reveal = useLatestCallback(() => {
    const index = shown ? issues.findIndex((issue) => same(shown, issue)) : -1;
    if (index >= 0) list.scrollToIndex(index, { align: "auto" });
  });
  // An issue opened from the page before, or drawn at random, may be far down.
  useEffect(reveal, [draw, reveal]);

  const rows = list.getVirtualItems();
  return (
    <div ref={scroller} className="up-issues">
      <div role="list" aria-label="Open issues" style={{ position: "relative", height: list.getTotalSize() }}>
        <div style={{ position: "absolute", insetInline: 0, top: 0, transform: `translateY(${rows[0]?.start ?? 0}px)` }}>
          {rows.map(({ index, key }) => {
            const issue = issues[index]!;
            return (
              <div key={key} ref={list.measureElement} data-index={index} role="listitem" aria-setsize={issues.length} aria-posinset={index + 1}>
                <IssueRow issue={issue} project={names.get(issue.repo)} mine={!issue.taken && !startable.has(issue)} current={same(shown, issue)} onOpen={onOpen} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Memoized: a pick, a scroll or a letter in the filter draws only the rows that changed.
const IssueRow = memo(function IssueRow({ issue, project, mine, current, onOpen }: {
  issue: CloudUpstreamIssue;
  project: string | undefined;
  mine: boolean;
  current: boolean;
  onOpen: (issue: UpstreamIssueRef) => void;
}) {
  const note = issue.taken ? upstreamTakenText(issue.taken) : mine ? "You started it" : null;
  return (
    <button
      type="button"
      aria-current={current || undefined}
      className={cn("kit-row w-full !items-start !gap-2 !py-2 text-left", current && "!bg-[color:var(--kit-active)]", note && "opacity-55")}
      onClick={() => onOpen(issue)}
    >
      <GitHubIssueRowContent
        icon={<GitHubIssueStateIcon state="open" />}
        title={<UpstreamTitle>{issue.title}</UpstreamTitle>}
        number={issue.number}
        project={project}
        when={new Date(issue.createdAt).toISOString()}
        note={note}
        labels={issue.labels.map(({ name, color }) => ({ name, color: `#${color}` }))}
        person={issue.assignees[0]}
      />
    </button>
  );
});
