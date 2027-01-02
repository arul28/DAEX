import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CircleNotch, GithubLogo, Sparkle } from "@phosphor-icons/react";
import type { CloudUpstreamIssueDetail, CloudUpstreamTask } from "../../../../../account-directory/src/cloud/contract";
import { useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";
import { AdeCloudTray, CloudSizeButton } from "../chat/AdeCloudComposerParts";
import { useKeepClearOfNotices } from "../app/toast/cornerNoticeDock";
import { showToast } from "../app/toast/toastStore";
import { adeCloudAccountBlock, runAdeCloudTrayAction, useAdeCloudDraft } from "../chat/useAdeCloudDraft";
import { GitHubIssueView } from "../issues/GitHubIssueView";
import type { GitHubIssueComment, GitHubIssueDetail } from "../issues/githubIssueStore";
import { IssueViewerFrame, IssueViewerHeader } from "../issues/issueViewerParts";
import { settingsRouteFor } from "../settings/settingsManifest";
import { SessionLaunchModelControls } from "../shared/SessionLaunchModelControls";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/dialog";
import { Banner, type BannerModel } from "../ui/notice";
import { upstreamIssueKey } from "../../../shared/upstreamRoutes";
import { launchUpstreamTask } from "./launchUpstreamTask";
import { defaultUpstreamMessage, editedUpstreamMessages } from "./upstreamMessages";
import { ConnectGithubButton, GithubAccountMenu, useUpstreamGithub } from "./upstreamGithub";
import { UpstreamCreditsPill, upstreamTakenText } from "./upstreamParts";
import { upstreamTaskRoute, useUpstreamTasks } from "./upstreamTaskState";
import { useUpstreamLaunchSetup } from "./useUpstreamLaunchSetup";

/**
 * One issue in DAEX's own issue viewer. The dock starts the work instead of a
 * lane on this machine. `started` is this person's task on it. Memoized: the
 * filter beside it and its list draw without it.
 */
export const UpstreamIssue = memo(function UpstreamIssue({ repo, number, started, onViewAll }: { repo: string; number: number; started: CloudUpstreamTask | null; onViewAll: () => void }) {
  const { state, retry } = useAdeCloudAccountRead({ call: "upstreamIssue", repo, number });
  const detail = state.data;
  const issue = useMemo(() => (detail ? issueOf(detail) : null), [detail]);
  const comments = useMemo<GitHubIssueComment[]>(() => (detail?.comments ?? []).map((comment) => ({ ...comment, url: null, createdAt: iso(comment.createdAt) })), [detail]);
  const name = upstreamIssueKey({ repo, number });
  const url = issue?.url ?? `https://github.com/${repo}/issues/${number}`;
  const failed = state.status === "failed" ? state : null;
  const gone = failed?.code === "not_found" || failed?.code === "issue_closed";
  return (
    <IssueViewerFrame
      variant="pane"
      ariaLabel={`GitHub issue ${name}`}
      header={(
        <IssueViewerHeader
          mark={<GithubLogo size={14} weight="fill" />}
          label={name}
          state={null}
          loading={state.status === "loading"}
          onRefresh={retry}
          url={url}
          openLabel="Open on GitHub"
          onViewAll={onViewAll}
        />
      )}
      dock={started ? <StartedDock task={started} /> : detail && issue && !gone ? <LaunchDock detail={detail} issue={issue} /> : null}
    >
      {failed ? (
        <div className="p-4">
          <Banner
            layout="inline"
            model={{
              id: "upstream-issue",
              tone: gone ? "warning" : "error",
              report: false,
              title: gone ? "This issue is gone" : `Couldn't load ${name}`,
              detail: failed.message,
              actions: [...(gone ? [] : [{ label: "Retry", onClick: retry }]), { label: "Open on GitHub", href: url }],
            }}
          />
        </div>
      ) : null}
      {issue ? (
        <>
          <GitHubIssueView issue={issue} activityDefaultOpen comments={comments} />
          {detail?.shortened ? <p className="px-[22px] pb-5 text-[12px] text-[color:var(--kit-text-3)]">The rest is on GitHub.</p> : null}
        </>
      ) : failed ? null : (
        <div className="flex items-center gap-2 px-5 py-6 text-[12px] text-[color:var(--kit-text-3)]"><CircleNotch size={13} className="animate-spin" /> Loading {name}…</div>
      )}
    </IssueViewerFrame>
  );
});

const iso = (at: number) => new Date(at).toISOString();

function issueOf({ issue, body }: CloudUpstreamIssueDetail): GitHubIssueDetail {
  const [owner = "", repo = ""] = issue.repo.split("/");
  return {
    owner,
    repo,
    number: issue.number,
    title: issue.title,
    body,
    url: issue.url,
    state: "open",
    stateReason: null,
    labels: issue.labels.map(({ name, color }) => ({ name, color: `#${color}` })),
    assignees: issue.assignees,
    author: issue.author,
    milestone: issue.milestone,
    milestoneNumber: null,
    commentCount: issue.comments,
    createdAt: iso(issue.createdAt),
    updatedAt: iso(issue.updatedAt),
    closedAt: null,
    isPullRequest: false,
  };
}

/** The person works on it already: the way to that chat. */
function StartedDock({ task }: { task: CloudUpstreamTask }) {
  const navigate = useNavigate();
  const [view] = useUpstreamTasks(useMemo(() => [task], [task]));
  return (
    <div className="ade-issue-frame-dock up-dock">
      <Button variant="primary" casing="sentence" onClick={() => navigate(upstreamTaskRoute(view!))}>Open your chat</Button>
    </div>
  );
}

/** What runs the task, with a new chat's own pickers, and the one button that starts it. */
function LaunchDock({ detail, issue }: { detail: CloudUpstreamIssueDetail; issue: GitHubIssueDetail }) {
  const navigate = useNavigate();
  const setup = useUpstreamLaunchSetup();
  const github = useUpstreamGithub();
  const { repo, taken } = detail.issue;
  const cloud = useAdeCloudDraft({ enabled: true, originUrl: `https://github.com/${repo}` });
  const name = upstreamIssueKey(detail.issue);
  const [message, setMessage] = useState<string | null>(() => editedUpstreamMessages.get(name) ?? null);
  const edit = (next: string | null) => {
    if (next == null) editedUpstreamMessages.delete(name);
    else editedUpstreamMessages.set(name, next);
    setMessage(next);
  };
  const [editing, setEditing] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const standard = defaultUpstreamMessage(detail.issue);
  const text = message ?? standard;
  const upstreamCredits = cloud.account?.upstream?.credits ?? null;
  const notice = taken ? null : adeCloudAccountBlock(cloud.account, { newLane: true, personMessage: true, sizeId: cloud.tierId, os: cloud.os, upstream: true });
  const totalHoursLeftMilli = cloud.hoursLeftMilli != null
    ? cloud.hoursLeftMilli + (upstreamCredits?.leftMilli ?? 0)
    : null;
  // What stops the launch, in the person's words. The account's own reasons show in the tray.
  const blocked = taken ? `${upstreamTakenText(taken)}.` : cloud.doBlock ?? null;
  const problem: BannerModel | null = error ? { id: "upstream-launch", tone: "error", title: `Couldn't start ${name}`, detail: error }
    : blocked ? { id: "upstream-blocked", tone: "warning", title: blocked }
    : setup.modelsFailed ? { id: "upstream-models", tone: "error", title: "Couldn't load the models", actions: [{ label: "Try again", onClick: setup.modelsFailed }] }
    : null;
  const ready = Boolean(setup.config.modelId && text.trim() && !blocked && !notice && github.needed === false);

  const dock = useRef<HTMLDivElement>(null);
  useKeepClearOfNotices(dock);
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const launch = async () => {
    if (!ready || launching) return;
    if (setup.problem) {
      setup.refresh();
      setError(setup.problem);
      return;
    }
    setLaunching(true);
    setError(null);
    const failed = await launchUpstreamTask({
      repo,
      issue,
      text,
      config: setup.config,
      cloud: { sizeId: cloud.tierId, sizePicked: cloud.pickedTier != null, os: cloud.os },
      here: () => here.current,
      navigate,
    });
    if (!failed) {
      editedUpstreamMessages.delete(name);
      if (!setup.config.payer?.chosen?.connection?.id.startsWith("api:")) setup.recordRecent(setup.config.modelId);
    } else if (here.current) {
      setError(failed);
      setLaunching(false);
    } else {
      showToast({ tone: "error", report: false, title: `Couldn't start ${name}`, message: failed });
    }
  };

  return (
    <div ref={dock} className="ade-issue-frame-dock up-dock">
      {notice || problem ? (
        <div className="up-dock-notices">
          {notice ? <AdeCloudTray notice={notice} entry="home_composer" onAction={(action) => runAdeCloudTrayAction(action, navigate, "home_composer")} /> : null}
          {problem ? <Banner model={problem} /> : null}
        </div>
      ) : null}
      <SessionLaunchModelControls
        config={setup.config}
        connections={setup.connections}
        onChange={setup.onChange}
        pickerProps={setup.pickerProps}
        showSessionType={false}
        disabled={launching}
        onOpenHarnessSettings={() => navigate(settingsRouteFor("agents.harnesses"))}
      />
      <CloudSizeButton
        tiers={cloud.tiers}
        tierId={cloud.tierId}
        onChoose={cloud.chooseTier}
        disabled={launching}
        hoursLeftMilli={totalHoursLeftMilli}
        words={cloud.words}
        priced={cloud.priced}
        macOffer={cloud.macOffer}
        os={cloud.os}
        onChooseOs={cloud.chooseOs}
      />
      <UpstreamCreditsPill variant="dock" />
      {github.needed ? (
        <p className="up-dock-github" role="status">
          {github.waiting ? "Finish in your browser. This page goes on by itself."
            : github.ended ? "GitHub ended your connection. Connect it again to start."
            : "Your agent opens the pull request from your GitHub account."}
        </p>
      ) : null}
      <span className="up-dock-actions">
        {github.login ? <GithubAccountMenu login={github.login} /> : null}
        <Button variant="ghost" casing="sentence" disabled={launching} onClick={() => setEditing(true)}>Edit message</Button>
        {github.needed ? <ConnectGithubButton /> : (
          <Button variant="primary" casing="sentence" className="gap-1.5" disabled={!ready || launching} aria-busy={launching} onClick={() => void launch()}>
            {launching ? <CircleNotch size={13} className="animate-spin" /> : <Sparkle size={13} weight="fill" />}
            Launch
          </Button>
        )}
      </span>
      {editing ? (
        <Dialog
          open
          onOpenChange={setEditing}
          title="First message"
          width={640}
          footerStart={message != null && message !== standard
            ? <button type="button" className="kit-btn kit-btn-ghost" onClick={() => edit(null)}>Reset</button>
            : null}
          actions={[{ label: "Done", onClick: () => setEditing(false) }]}
        >
          <textarea
            className="kit-input up-message-edit"
            aria-label="First message"
            value={text}
            spellCheck={false}
            onChange={(event) => edit(event.target.value)}
          />
        </Dialog>
      ) : null}
    </div>
  );
}
