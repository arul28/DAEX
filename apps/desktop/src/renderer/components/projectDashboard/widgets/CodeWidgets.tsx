import { useMemo } from "react";
import { ArrowDown, ArrowUp, GitBranch, GithubLogo, GitPullRequest, ListChecks, Pulse, TerminalWindow } from "@phosphor-icons/react";
import { relativeTimeShort } from "../../home/widgets/widgetHooks";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { ProviderLogo } from "../../shared/ProviderLogos";
import { LinearMark, LinearPriorityIcon, LinearStateIcon } from "../../lanes/linearBrand";
import { useProjectDashboardData, type DashboardChat, type DashboardLane, type DashboardPr, type ProjectHomeIssue } from "../projectDashboardData";
import { ProjectWidgetCard, WidgetFilterPills, useWidgetSetting, type ProjectWidgetProps, WidgetList, LIST_RENDER_CAP } from "./ProjectWidgetCard";
import { ChecksRing, MachineGlyph, PrStateTile } from "./visuals";

// ── Working now: who is working, on which machine, and who waits on you ──

function ChatGlyph({ chat }: { chat: DashboardChat }) {
  return (
    <span className="pdw-chat-glyph" data-state={chat.state}>
      {chat.provider ? <ProviderLogo family={chat.provider} size={18} /> : <TerminalWindow size={15} aria-hidden />}
      <span className="pdw-chat-pip" aria-hidden />
    </span>
  );
}

export function WorkingNowWidget({ item, expanded }: ProjectWidgetProps) {
  const { snapshot, actions } = useProjectDashboardData();
  const [filter, setFilter] = useWidgetSetting<"all" | "needs_you" | "running">(item, "filter", "all", expanded);
  const rows = useMemo(() => snapshot?.chats ?? [], [snapshot]);
  const waiting = rows.filter((row) => row.state === "needs_you").length;
  const filtered = useMemo(() => (filter === "all" ? rows : rows.filter((row) => row.state === filter)), [rows, filter]);
  const shown = filtered.slice(0, expanded ? filtered.length : LIST_RENDER_CAP);
  const now = Date.now();

  return (
    <ProjectWidgetCard
      icon={Pulse}
      title="Working now"
      count={rows.length || null}
      scope={waiting > 0 ? <span className="pdw-scope-warn">{waiting} {waiting === 1 ? "waits" : "wait"} on you</span> : null}
      expanded={expanded}
      headerRight={
        <WidgetFilterPills
          label="Filter chats"
          value={filter}
          onChange={setFilter}
          options={[
            { id: "all", label: "All" },
            { id: "needs_you", label: "Needs you" },
            { id: "running", label: "Running" },
          ]}
        />
      }
    >
      {shown.length === 0 ? (
        <div className="pd-empty">No chat is running in this project.</div>
      ) : (
        <WidgetList item={item} expanded={expanded} total={filtered.length}>
          {shown.map((chat) => (
            <button
              key={chat.id}
              type="button"
              role="listitem"
              className="pd-row pdw-chat-row"
              data-state={chat.state}
              onClick={() => actions.openChat(chat.sessionId)}
            >
              <ChatGlyph chat={chat} />
              <div className="pd-row-main">
                <div className="pd-row-title">{chat.title}</div>
                <div className="pdw-sub">
                  {chat.state === "needs_you" ? <span className="pdw-needs">Needs you</span> : null}
                  <span className="pdw-sub-text">{chat.laneName}</span>
                  {!chat.local ? (
                    <span className="pdw-machine">
                      <MachineGlyph kind={chat.machineKind} size={11} />
                      {chat.machineName}
                    </span>
                  ) : null}
                </div>
              </div>
              <span className="pd-row-ago">{relativeTimeShort(chat.lastActivityAt, now)}</span>
            </button>
          ))}
        </WidgetList>
      )}
    </ProjectWidgetCard>
  );
}

function committedAgo(at: number): string {
  const age = relativeTimeShort(at);
  return age === "now" ? "Committed just now" : `Committed ${age} ago`;
}

type LaneRow = {
  lane: DashboardLane;
  chat: DashboardChat | null;
  /** Other live chats in the lane, past the one shown. */
  moreChats: number;
  pr: DashboardPr | null;
  rank: number;
  idle: boolean;
};

/** What a lane is doing, most urgent first: a chat waiting on you, a running chat, failing checks, unsaved or stale work. */
function laneRows(lanes: readonly DashboardLane[], chats: readonly DashboardChat[], prs: readonly DashboardPr[]): LaneRow[] {
  return lanes.map((lane) => {
    const own = chats.filter((chat) => chat.laneId === lane.id && chat.machineName === lane.machineName);
    const chat = own.find((c) => c.state === "needs_you") ?? own[0] ?? null;
    // By the tracked lane's id; an untracked PR by its linked lane's stored name, on this machine only.
    const pr = prs.find((p) => (p.tracked?.laneId ? p.tracked.laneId === lane.id : lane.local && p.laneName != null && p.laneName === lane.storedName)) ?? null;
    const rank = chat?.state === "needs_you" ? 0
      : chat ? 1
        : pr?.checksStatus === "failing" ? 2
          : lane.dirty || lane.behind > 0 || lane.rebasing ? 3
            : pr ? 4
              : 5;
    return { lane, chat, moreChats: Math.max(0, own.length - 1), pr, rank, idle: rank === 5 };
  }).sort((a, b) =>
    a.rank - b.rank
    || Number(a.lane.primary) - Number(b.lane.primary)
    // Stable within a group: the newest commit, then the name. Never last
    // activity, which moves with every line a chat prints.
    || (b.lane.lastCommitAt ?? 0) - (a.lane.lastCommitAt ?? 0)
    || a.lane.label.localeCompare(b.lane.label));
}

// ── Lanes: what is happening in each lane ──

export function LanesWidget({ item, expanded }: ProjectWidgetProps) {
  const { snapshot, actions } = useProjectDashboardData();
  const [filter, setFilter] = useWidgetSetting<"all" | "active" | "attention">(item, "filter", "all", expanded);
  const rows = useMemo(
    () => laneRows(snapshot?.lanes ?? [], snapshot?.chats ?? [], snapshot?.prs.open ?? []),
    [snapshot],
  );
  const filtered = useMemo(() => {
    if (filter === "active") return rows.filter((row) => !row.idle);
    // From the facts, not the sort rank: a lane with failing checks stays here while a chat runs in it.
    if (filter === "attention") {
      return rows.filter((row) => row.chat?.state === "needs_you" || row.pr?.checksStatus === "failing" || row.lane.behind > 0 || row.lane.rebasing);
    }
    return rows;
  }, [rows, filter]);
  const shown = filtered.slice(0, expanded ? filtered.length : LIST_RENDER_CAP);
  const active = rows.filter((row) => !row.idle).length;
  const base = snapshot?.defaultBranch ?? "main";
  const now = Date.now();

  return (
    <ProjectWidgetCard
      icon={GitBranch}
      title="Lanes"
      count={rows.length || null}
      scope={active > 0 ? `${active} active` : null}
      expanded={expanded}
      headerRight={
        <WidgetFilterPills
          label="Filter lanes"
          value={filter}
          onChange={setFilter}
          options={[
            { id: "all", label: "All" },
            { id: "active", label: "Active" },
            { id: "attention", label: "Needs you" },
          ]}
        />
      }
    >
      {shown.length === 0 ? (
        <div className="pd-empty">{rows.length === 0 ? "This project has no lanes yet." : "No lane matches."}</div>
      ) : (
        <WidgetList item={item} expanded={expanded} total={filtered.length}>
          {shown.map(({ lane, chat, moreChats, pr, idle }) => (
            <button
              key={`${lane.machineName}:${lane.id}`}
              type="button"
              role="listitem"
              className="pd-row pdw-lane-row"
              data-idle={idle ? "true" : undefined}
              data-needs={chat?.state === "needs_you" ? "true" : undefined}
              onClick={() => (chat ? actions.openChat(chat.sessionId) : actions.openLane(lane.id, lane.machineId))}
            >
              <span className="pdw-lane-bar" style={lane.color ? { background: lane.color } : undefined} aria-hidden />
              <div className="pd-row-main">
                <div className="pdw-lane-title">
                  <span className="pd-row-title">{lane.label}</span>
                  {!lane.local ? (
                    <span className="pdw-machine">
                      <MachineGlyph kind={lane.machineKind} size={11} />
                      {lane.machineName}
                    </span>
                  ) : null}
                </div>
                <div className="pdw-sub pdw-lane-activity">
                  {chat ? (
                    <>
                      <span className="pdw-lane-chat" data-state={chat.state}>
                        {chat.provider ? <ProviderLogo family={chat.provider} size={12} /> : <TerminalWindow size={11} aria-hidden />}
                        <i aria-hidden />
                      </span>
                      {chat.state === "needs_you" ? <span className="pdw-needs">Needs you</span> : null}
                      <span className="pdw-sub-text">{chat.title}</span>
                      {moreChats > 0 ? <span className="pdw-key kit-num">+{moreChats}</span> : null}
                    </>
                  ) : lane.rebasing ? (
                    <span className="pd-tone-warn">Rebasing</span>
                  ) : lane.dirty ? (
                    <span className="pdw-sub-text">
                      {lane.changedFiles > 0 ? `${lane.changedFiles} ${lane.changedFiles === 1 ? "file" : "files"} not committed` : "Changes not committed"}
                    </span>
                  ) : lane.lastCommitAt ? (
                    <span className="pdw-sub-text">{committedAgo(lane.lastCommitAt)}</span>
                  ) : (
                    <span className="pdw-sub-text">No activity</span>
                  )}
                </div>
              </div>
              <span className="pdw-lane-side">
                {lane.behind > 0 ? (
                  <span className="pdw-behind kit-num" title={`${lane.behind} commits behind ${base}`}>
                    <ArrowDown size={10} weight="bold" aria-hidden />
                    {lane.behind}
                  </span>
                ) : null}
                {chat && lane.dirty ? (
                  <span className="pdw-dirty" title={`${lane.changedFiles} files not committed`}>
                    <i aria-hidden />
                    {lane.changedFiles > 0 ? <span className="kit-num">{lane.changedFiles}</span> : null}
                  </span>
                ) : null}
                {pr ? (
                  <span className="pdw-lane-pr" title={`#${pr.number} ${pr.title}`}>
                    <PrStateTile state={pr.state} size={18} />
                    <span className="kit-num">#{pr.number}</span>
                    {pr.checks ? <ChecksRing checks={pr.checks} size={13} /> : null}
                  </span>
                ) : null}
                {!pr && !chat && lane.ahead > 0 ? (
                  <span className="pdw-ahead kit-num" title={`${lane.ahead} commits not in a pull request yet`}>
                    <ArrowUp size={10} weight="bold" aria-hidden />
                    {lane.ahead}
                  </span>
                ) : null}
                {chat ? <span className="pd-row-ago">{relativeTimeShort(chat.lastActivityAt, now)}</span> : null}
              </span>
            </button>
          ))}
        </WidgetList>
      )}
    </ProjectWidgetCard>
  );
}

// ── Issues: the tracker's own mark, Linear-style state and priority, and the lane working on it ──

function TrackerMark({ tracker }: { tracker: ProjectHomeIssue["tracker"] }) {
  if (tracker === "Linear") return <span className="pdw-tracker" data-tracker="linear" title="Linear"><LinearMark size={11} /></span>;
  if (tracker === "GitHub") return <span className="pdw-tracker" data-tracker="github" title="GitHub"><GithubLogo size={12} weight="fill" aria-hidden /></span>;
  return <span className="pdw-tracker" data-tracker="jira" title="Jira">J</span>;
}

export function IssuesWidget({ item, expanded }: ProjectWidgetProps) {
  const { snapshot, actions } = useProjectDashboardData();
  const [stateFilter, setStateFilter] = useWidgetSetting<"all" | "started" | "todo">(item, "state", "all", expanded);
  const issues = useMemo(() => snapshot?.issues ?? [], [snapshot]);
  const filtered = useMemo(() => {
    if (stateFilter === "started") return issues.filter((issue) => issue.stateType === "started");
    if (stateFilter === "todo") return issues.filter((issue) => issue.stateType !== "started");
    return issues;
  }, [issues, stateFilter]);
  const shown = filtered.slice(0, expanded ? filtered.length : LIST_RENDER_CAP);

  return (
    <ProjectWidgetCard
      icon={ListChecks}
      title="Issues"
      count={issues.length || null}
      scope="linked to lanes"
      expanded={expanded}
      headerRight={
        <WidgetFilterPills
          label="Filter issues"
          value={stateFilter}
          onChange={setStateFilter}
          options={[
            { id: "all", label: "All" },
            { id: "started", label: "In progress" },
            { id: "todo", label: "To do" },
          ]}
        />
      }
    >
      {shown.length === 0 ? (
        <div className="pd-empty">{issues.length === 0 ? "No open issue is linked to a lane here." : "No issue matches."}</div>
      ) : (
        <WidgetList item={item} expanded={expanded} total={filtered.length}>
          {shown.map((issue) => (
            <button key={issue.key} type="button" role="listitem" className="pd-row pdw-issue-row" onClick={() => actions.openIssue(issue)}>
              <span className="pdw-issue-state" title={issue.status}>
                <LinearStateIcon stateType={issue.stateType} size={14} />
              </span>
              <div className="pd-row-main">
                <div className="pd-row-title">{issue.title}</div>
                <div className="pdw-sub">
                  <TrackerMark tracker={issue.tracker} />
                  <span className="pdw-key kit-num">{issue.label}</span>
                  {issue.lanes[0] ? (
                    <span className="pdw-link-chip" title={`Lane: ${laneDisplayName(issue.lanes[0])}`}>
                      <GitBranch size={10} aria-hidden />
                      {laneDisplayName(issue.lanes[0])}
                    </span>
                  ) : null}
                  {issue.prs.length > 0 ? (
                    <span className="pdw-link-chip">
                      <GitPullRequest size={10} aria-hidden />
                      {issue.prs.length}
                    </span>
                  ) : null}
                </div>
              </div>
              {issue.priority > 0 ? (
                <span className="pdw-priority" title="Priority">
                  <LinearPriorityIcon priority={issue.priority} size={14} />
                </span>
              ) : null}
            </button>
          ))}
        </WidgetList>
      )}
    </ProjectWidgetCard>
  );
}
