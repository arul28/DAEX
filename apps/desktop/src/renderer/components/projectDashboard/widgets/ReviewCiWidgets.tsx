import { useMemo } from "react";
import type { BranchRunsResult, BranchWorkflowRun, OpenProjectBinding } from "../../../../shared/types";
import { CheckCircle, Eye, GitPullRequest, XCircle } from "@phosphor-icons/react";
import { relativeTimeShort } from "../../home/widgets/widgetHooks";
import { isOlderMachineReadError, usePinnedActiveRead, useProjectDashboardData, type DashboardPr } from "../projectDashboardData";
import type { DraftContextAttachment } from "../projectDashboardLayout";
import { ProjectWidgetCard, WidgetFilterPills, WidgetReadState, useWidgetSetting, type ProjectWidgetProps, WidgetList, LIST_RENDER_CAP } from "./ProjectWidgetCard";
import { AgeChip, AvatarStack, ChecksRing, DiffStat, PrStateTile, RunStrip, type RunState } from "./visuals";

function PrLoadState({ loaded, error, empty }: { loaded: boolean; error: string | null; empty: string }) {
  if (error) return <div className="pd-empty">{error}</div>;
  if (!loaded) return <div className="pd-empty">Reading pull requests…</div>;
  return <div className="pd-empty">{empty}</div>;
}

// ── Needs your review: who asked, how big, and how long it has waited ──

export function NeedsReviewWidget({ item, expanded }: ProjectWidgetProps) {
  const { snapshot, actions } = useProjectDashboardData();
  const queue = useMemo(() => snapshot?.reviewQueue ?? [], [snapshot]);
  const prs = snapshot?.prs;
  const shown = queue.slice(0, expanded ? queue.length : LIST_RENDER_CAP);
  const oldest = queue.reduce((min, pr) => Math.min(min, pr.updatedAt || min), Date.now());
  const now = Date.now();

  return (
    <ProjectWidgetCard
      icon={Eye}
      title="Needs your review"
      count={queue.length || null}
      scope={queue.length > 1 && relativeTimeShort(oldest, now) !== "now" ? `oldest ${relativeTimeShort(oldest, now)}` : null}
      expanded={expanded}
    >
      {shown.length === 0 ? (
        <PrLoadState loaded={prs?.loaded ?? false} error={prs?.error ?? null} empty="Nothing waits on your review." />
      ) : (
        <WidgetList item={item} expanded={expanded} total={queue.length}>
          {shown.map((pr) => (
            <button key={pr.id} type="button" role="listitem" className="pd-row pdw-review-row" onClick={() => actions.openPr(pr)}>
              <AvatarStack people={pr.author ? [{ login: pr.author }] : []} size={24} />
              <div className="pd-row-main">
                <div className="pd-row-title">{pr.title}</div>
                <div className="pdw-sub">
                  <span className="pdw-key kit-num">#{pr.number}</span>
                  {pr.author ? <span className="pdw-sub-text">{pr.author}</span> : null}
                  {pr.additions != null && pr.deletions != null ? <DiffStat additions={pr.additions} deletions={pr.deletions} /> : null}
                </div>
              </div>
              <AgeChip since={pr.updatedAt} now={now} />
            </button>
          ))}
        </WidgetList>
      )}
    </ProjectWidgetCard>
  );
}

// ── Pull requests: state tile, the checks ring, and the size of the change ──

export function PullRequestsWidget({ item, expanded }: ProjectWidgetProps) {
  const { snapshot, actions } = useProjectDashboardData();
  const [filter, setFilter] = useWidgetSetting<"all" | "mine" | "draft">(item, "filter", "all", expanded);
  const open = useMemo(() => snapshot?.prs.open ?? [], [snapshot]);
  const filtered = useMemo(() => {
    if (filter === "mine") return open.filter((pr) => pr.isMine);
    if (filter === "draft") return open.filter((pr) => pr.state === "draft");
    return open;
  }, [open, filter]);
  const shown = filtered.slice(0, expanded ? filtered.length : LIST_RENDER_CAP);
  const failing = open.filter((pr) => pr.checksStatus === "failing").length;

  return (
    <ProjectWidgetCard
      icon={GitPullRequest}
      title="Pull requests"
      count={open.length || null}
      scope={failing > 0 ? <span className="pdw-scope-crit">{failing} failing</span> : null}
      expanded={expanded}
      headerRight={
        <WidgetFilterPills
          label="Filter pull requests"
          value={filter}
          onChange={setFilter}
          options={[
            { id: "all", label: "Open" },
            { id: "mine", label: "Mine" },
            { id: "draft", label: "Drafts" },
          ]}
        />
      }
    >
      {shown.length === 0 ? (
        <PrLoadState loaded={snapshot?.prs.loaded ?? false} error={snapshot?.prs.error ?? null} empty={open.length === 0 ? "No open pull requests." : "No pull request matches."} />
      ) : (
        <WidgetList item={item} expanded={expanded} total={filtered.length}>
          {shown.map((pr) => (
            <button key={pr.id} type="button" role="listitem" className="pd-row pdw-pr-row" onClick={() => actions.openPr(pr)}>
              <PrStateTile state={pr.state} size={26} />
              <div className="pd-row-main">
                <div className="pd-row-title">{pr.title}</div>
                <div className="pdw-sub">
                  <span className="pdw-key kit-num">#{pr.number}</span>
                  {pr.author ? <AvatarStack people={[{ login: pr.author }]} size={13} /> : null}
                  <span className="pdw-sub-text">{pr.laneName ?? pr.author ?? ""}</span>
                </div>
              </div>
              <span className="pdw-pr-meta">
                {pr.additions != null && pr.deletions != null ? <DiffStat additions={pr.additions} deletions={pr.deletions} numbers={false} /> : null}
                <ChecksRing checks={pr.checks} size={16} />
              </span>
            </button>
          ))}
        </WidgetList>
      )}
    </ProjectWidgetCard>
  );
}

// ── CI health: the latest commits on main and their runs, the workflows failing now, and your PRs with failing checks ──

function runStateOf(run: BranchWorkflowRun): RunState {
  if (run.status !== "completed") return "running";
  if (run.conclusion === "success" || run.conclusion === "skipped" || run.conclusion === "neutral") return "pass";
  if (run.conclusion === "cancelled") return "cancelled";
  return "fail";
}

/** One commit on the branch and every workflow run for it. A repository can start several workflows per push. */
type CommitRuns = { sha: string; title: string; runs: BranchWorkflowRun[]; state: RunState; at: number; url: string | null };

function commitsOf(runs: readonly BranchWorkflowRun[]): CommitRuns[] {
  const bySha = new Map<string, BranchWorkflowRun[]>();
  for (const run of runs) {
    const list = bySha.get(run.headSha);
    if (list) list.push(run);
    else bySha.set(run.headSha, [run]);
  }
  return [...bySha.entries()].map(([sha, list]) => {
    const states = list.map(runStateOf);
    const state: RunState = states.includes("fail") ? "fail" : states.includes("running") ? "running" : states.includes("pass") ? "pass" : "cancelled";
    const at = Math.max(...list.map((run) => Date.parse(run.updatedAt) || 0));
    const failed = list.find((run) => runStateOf(run) === "fail");
    return { sha, title: list[0]?.commitTitle ?? sha.slice(0, 7), runs: list, state, at, url: (failed ?? list[0])?.htmlUrl || null };
  }).sort((a, b) => b.at - a.at);
}

const BRANCH_RUNS_LIMIT = 60;
const COMMITS_SHOWN = 20;

/** The latest runs on the repository's default branch (the service resolves it on GitHub). */
function readDefaultBranchRuns(pin: OpenProjectBinding | null): Promise<BranchRunsResult> {
  const getRuns = window.ade?.prs?.getBranchRuns;
  if (!getRuns) return Promise.resolve({ branch: "main", runs: [], unavailableReason: "Runs are unavailable here." });
  return getRuns({ limit: BRANCH_RUNS_LIMIT }, pin).catch((error: unknown) => {
    // A machine on an older DAEX has no such read yet: say what fixes it.
    if (isOlderMachineReadError(error)) {
      return { branch: "main", runs: [], unavailableReason: "Update DAEX on this project's machine to see its runs." };
    }
    throw error;
  });
}

/** "Fix": fills the prompt box with a fix request and attaches the failing check. */
function FixButton({ prompt, context }: { prompt: string; context: DraftContextAttachment }) {
  const { actions } = useProjectDashboardData();
  return (
    <button type="button" className="pd-row-action" onClick={() => actions.fillPrompt(prompt, context)}>
      Fix
    </button>
  );
}

function WorkflowRow({ name, run, branch }: { name: string; run: BranchWorkflowRun; branch: string }) {
  const { actions } = useProjectDashboardData();
  return (
    <div role="listitem" className="pd-row pdw-check-row">
      <XCircle size={14} weight="fill" className="pd-tone-danger" aria-label="Failing" />
      <button type="button" className="pd-row-main pdw-plain" onClick={() => run.htmlUrl && actions.openUrl(run.htmlUrl)}>
        <span className="pd-row-title">{name}</span>
        <span className="pdw-sub">
          <span className="pdw-sub-text">{run.commitTitle ?? run.headSha.slice(0, 7)}</span>
        </span>
      </button>
      <FixButton
        prompt={`The "${name}" workflow fails on ${branch} (${run.htmlUrl}). Read the failing run, find the cause, and fix it.`}
        context={{ kind: "ci", label: name, branch, source: run.workflowPath ?? "GitHub Actions", url: run.htmlUrl || undefined }}
      />
    </div>
  );
}

function PrCheckRow({ pr }: { pr: DashboardPr }) {
  const { actions } = useProjectDashboardData();
  return (
    <div role="listitem" className="pd-row pdw-check-row">
      <PrStateTile state={pr.state} size={20} />
      <button type="button" className="pd-row-main pdw-plain" onClick={() => actions.openPr(pr)}>
        <span className="pd-row-title">{pr.title}</span>
        <span className="pdw-sub">
          <span className="pdw-key kit-num">#{pr.number}</span>
          <span className="pd-tone-danger">Checks failing</span>
        </span>
      </button>
      <FixButton
        prompt={`Pull request #${pr.number} (${pr.title}) has failing checks. Read the failing checks, find the cause, and fix it.`}
        context={{ kind: "ci", label: `#${pr.number} checks`, branch: pr.tracked?.headBranch, source: "GitHub checks", url: pr.url ?? undefined }}
      />
    </div>
  );
}

function CommitRow({ commit, now }: { commit: CommitRuns; now: number }) {
  const { actions } = useProjectDashboardData();
  return (
    <button type="button" role="listitem" className="pd-row pdw-run-line" data-state={commit.state} onClick={() => commit.url && actions.openUrl(commit.url)}>
      <span className="pdw-run-dot" aria-hidden />
      <span className="pd-row-main">
        <span className="pd-row-title">{commit.title}</span>
        <span className="pdw-sub">
          <span className="pdw-key kit-num">{commit.sha.slice(0, 7)}</span>
          <span className="pdw-sub-text">{commit.runs.length === 1 ? commit.runs[0]!.name : `${commit.runs.length} workflows`}</span>
        </span>
      </span>
      <span className="pd-row-ago">{relativeTimeShort(commit.at, now)}</span>
    </button>
  );
}

const COMMIT_STATE_WORD: Record<RunState, string> = { pass: "passed", fail: "failed", running: "running", cancelled: "cancelled" };

type CiRow =
  | { kind: "workflow"; id: string; name: string; run: BranchWorkflowRun }
  | { kind: "pr"; id: string; pr: DashboardPr }
  | { kind: "commit"; id: string; commit: CommitRuns };

export function CiHealthWidget({ item, expanded }: ProjectWidgetProps) {
  const { snapshot, actions, active } = useProjectDashboardData();
  const { data: result, failed, retry } = usePinnedActiveRead("ci-health", readDefaultBranchRuns, active, "");
  // The repository's default branch on GitHub, as the read reports it.
  const branch = result?.branch ?? snapshot?.defaultBranch ?? "main";
  const runs = useMemo(() => result?.runs ?? [], [result]);
  const commits = useMemo(() => commitsOf(runs).slice(0, COMMITS_SHOWN), [runs]);
  const now = Date.now();

  const settled = commits.filter((commit) => commit.state === "pass" || commit.state === "fail");
  const passed = settled.filter((commit) => commit.state === "pass").length;
  const rate = settled.length > 0 ? Math.round((passed / settled.length) * 100) : null;
  const latest = commits[0] ?? null;
  const running = commits.filter((commit) => commit.state === "running").length;

  // Oldest on the left, like a timeline.
  const strip = useMemo(
    () => [...commits].reverse().map((commit) => ({
      id: commit.sha,
      state: commit.state,
      title: `${commit.title} (${commit.runs.length} ${commit.runs.length === 1 ? "run" : "runs"}, ${COMMIT_STATE_WORD[commit.state]})`,
      url: commit.url,
    })),
    [commits],
  );

  const rows = useMemo<CiRow[]>(() => {
    // A workflow fails now when its newest finished run failed.
    const latestByWorkflow = new Map<string, BranchWorkflowRun>();
    for (const run of runs) {
      if (run.status !== "completed" || run.conclusion === "cancelled" || run.conclusion === "skipped") continue;
      const key = run.workflowPath ?? run.name;
      if (!latestByWorkflow.has(key)) latestByWorkflow.set(key, run);
    }
    const failingWorkflows: CiRow[] = [...latestByWorkflow.entries()]
      .filter(([, run]) => runStateOf(run) === "fail")
      .map(([key, run]) => ({ kind: "workflow", id: `wf:${key}`, name: run.name, run }));
    const failingPrs: CiRow[] = (snapshot?.prs.open ?? [])
      .filter((pr) => pr.isMine && pr.checksStatus === "failing")
      .map((pr) => ({ kind: "pr", id: `pr:${pr.id}`, pr }));
    // Then the latest commits themselves, newest first, as many as the card has room for.
    const recent: CiRow[] = commits.map((commit) => ({ kind: "commit", id: `c:${commit.sha}`, commit }));
    return [...failingWorkflows, ...failingPrs, ...recent];
  }, [runs, commits, snapshot]);
  const failingCount = rows.filter((row) => row.kind !== "commit").length;
  const shown = rows.slice(0, expanded ? rows.length : LIST_RENDER_CAP);
  const tone = rate == null ? "quiet" : rate >= 90 ? "ok" : rate >= 70 ? "warn" : "crit";
  const unavailable = result?.unavailableReason ?? `No workflow has run on ${branch} yet.`;

  return (
    <ProjectWidgetCard icon={CheckCircle} title="CI health" scope={<span className="pdw-branch">{branch}</span>} expanded={expanded}>
      {commits.length === 0 && failingCount === 0 ? (
        <WidgetReadState loaded={result != null} failed={failed} retry={retry} loading={`Reading the runs on ${branch}…`} empty={unavailable} />
      ) : (
        <div className="pdw-checks">
          {commits.length > 0 ? (
            <>
              <div className="pdw-checks-head">
                <span className="pdw-checks-big kit-num" data-tone={tone}>
                  {rate ?? "–"}
                  <small>%</small>
                </span>
                <span className="pdw-checks-words">
                  <span>
                    of the last {settled.length} {settled.length === 1 ? "commit" : "commits"} passed
                  </span>
                  <span className="pdw-checks-last">
                    {running > 0 ? (
                      <span className="pd-tone-warn">{running} running now</span>
                    ) : latest ? (
                      <span>
                        Last finished {relativeTimeShort(latest.at, now)} ago,{" "}
                        <span className={latest.state === "fail" ? "pd-tone-danger" : latest.state === "pass" ? "pd-tone-ok" : "pd-tone-muted"}>{COMMIT_STATE_WORD[latest.state]}</span>
                      </span>
                    ) : null}
                  </span>
                </span>
              </div>
              <RunStrip runs={strip} onOpen={actions.openUrl} />
              {failed || result?.unavailableReason ? (
                // The rows are the last good answer: say the refresh failed, and offer Retry.
                <div className="pdw-checks-note">
                  <span>{result?.unavailableReason ?? "Could not refresh the runs."}</span>
                  <button type="button" className="kit-btn kit-btn-ghost" data-size="xs" onClick={retry}>
                    Retry
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="pdw-checks-note">{unavailable}</div>
          )}
          {failingCount === 0 && commits.length > 0 ? (
            <div className="pdw-checks-clear">
              <CheckCircle size={14} weight="fill" className="pd-tone-ok" aria-hidden />
              Nothing is failing on {branch}.
            </div>
          ) : null}
          {shown.length > 0 ? (
            <WidgetList item={item} expanded={expanded} total={rows.length}>
              {shown.map((row) => {
                switch (row.kind) {
                  case "workflow":
                    return <WorkflowRow key={row.id} name={row.name} run={row.run} branch={branch} />;
                  case "pr":
                    return <PrCheckRow key={row.id} pr={row.pr} />;
                  case "commit":
                    return <CommitRow key={row.id} commit={row.commit} now={now} />;
                }
              })}
            </WidgetList>
          ) : null}
        </div>
      )}
    </ProjectWidgetCard>
  );
}
