import { createContext, createElement, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  AdeUsageDailyPoint,
  AdeUsageStats,
  AttentionItem,
  LaneSummary,
  OpenProjectBinding,
  PrSummary,
  TerminalSessionSummary,
} from "../../../shared/types";
import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import { providerFromChatToolType } from "../../lib/sessions";
import { canonicalInputFromSummary, sessionNeedsYou, sessionStatusBucket } from "../../lib/terminalAttention";
import { useActivityStore } from "../../state/activityStore";
import { useAppStore, useRootAppStore, type CrossMachineMachineLanes } from "../../state/appStore";
import { feedFromAttention, feedFromProjectPrs, mergeFeed, type HomeFeedEvent } from "../home/homeFeed";
import { usePullRequests, type HomePr } from "../projects/ProjectWelcomeHome";
import type { DraftContextAttachment, ProjectWidgetItem } from "./projectDashboardLayout";
import { PROJECT_WIDGET_CATALOG, type DataDomain } from "./projectWidgetCatalog";
import type { ChecksSummary, MachineKind, PrVisualState } from "./widgets/visuals";

/**
 * The project page's data, all real, for the open project.
 *
 * - In memory, no reads: lanes and chats (the Work tab's own lists, and the
 *   copies of other machines in the cross-machine union) and the account's
 *   Activity stream.
 * - Read only while a widget on the page needs it: pull requests (Home's own
 *   loader, the PRs tab's snapshot) and this project's usage stats.
 * - Widget-only reads (scouts, running servers, proof, machine load) live in
 *   those widgets, so a page without them never reads them.
 *
 * Every read for another machine passes that machine's pin. Nothing polls on
 * a timer: the loaders reload on their own change events.
 */

// ── PR #2913 Issue Deduplication (reused verbatim in shape) ─────────

export type ProjectHomeReport = {
  pin: OpenProjectBinding;
  lanes: LaneSummary[] | null;
  chats: null;
  prs: PrSummary[] | null;
  asOf: number;
};

export type SourceIssue = {
  key: string;
  label: string;
  title: string;
  url: string | null;
  tracker: "Linear" | "GitHub" | "Jira";
  status: string;
  /** Linear's state kind ("backlog", "unstarted", "started", "completed", "canceled"), mapped for GitHub and Jira. */
  stateType: string;
  /** Linear priority: 0 none, 1 urgent … 4 low. */
  priority: number;
  completed: boolean;
  assignee: string | null;
  isMine?: boolean;
  tags?: string[];
  due?: string | null;
  workspace: string;
  updatedAt: string;
};

export type IssueLaneLink = { lane: LaneSummary; pin: OpenProjectBinding; machineId: string; key: string };
export type ProjectHomeIssue = SourceIssue & { lanes: IssueLaneLink[]; prs: PrSummary[] };

function laneIssues(lane: LaneSummary): SourceIssue[] {
  const linear = [...(lane.linearIssue ? [lane.linearIssue] : []), ...(lane.linearIssueLinks ?? []).map(({ issue }) => issue)];
  return [
    ...linear.map((issue): SourceIssue => ({
      key: `linear:${issue.id}`,
      label: issue.identifier,
      title: issue.title,
      url: issue.url,
      tracker: "Linear",
      status: issue.stateName,
      stateType: issue.stateType,
      priority: typeof issue.priority === "number" ? issue.priority : 0,
      completed: issue.stateType === "completed" || issue.stateType === "canceled",
      assignee: issue.assigneeName,
      due: typeof issue.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(issue.dueDate)
        ? issue.dueDate
        : issue.dueDate === null
          ? null
          : undefined,
      workspace: `Linear / ${issue.teamName ?? issue.teamKey}${issue.projectName ? ` / ${issue.projectName}` : ""}`,
      updatedAt: issue.updatedAt,
    })),
    ...(lane.githubIssueLinks ?? []).map(({ issue }): SourceIssue => ({
      key: `github:${issue.owner.toLowerCase()}/${issue.repo.toLowerCase()}#${issue.number}`,
      label: `#${issue.number}`,
      title: issue.title,
      url: issue.url,
      tracker: "GitHub",
      status: issue.state === "open" ? "Open" : "Closed",
      stateType: issue.state === "open" ? "unstarted" : "completed",
      priority: 0,
      completed: issue.state === "closed",
      assignee: issue.assignees.join(", ") || null,
      workspace: `GitHub / ${issue.owner}/${issue.repo}`,
      updatedAt: issue.updatedAt,
    })),
    ...(lane.jiraIssueLinks ?? []).map(({ issue }): SourceIssue => ({
      key: `jira:${issue.siteUrl}:${issue.id}`,
      label: issue.key,
      title: issue.title,
      url: issue.url,
      tracker: "Jira",
      status: issue.statusName,
      stateType: issue.statusCategory === "done" ? "completed" : issue.statusCategory === "indeterminate" ? "started" : "unstarted",
      priority: 0,
      completed: issue.statusCategory === "done",
      assignee: issue.assigneeName,
      workspace: `Jira / ${issue.projectKey}`,
      updatedAt: issue.updatedAt,
    })),
  ];
}

export function mergeProjectHomeIssues(
  reports: readonly ProjectHomeReport[],
  machineFor: (pin: OpenProjectBinding) => string,
  extraIssues: readonly SourceIssue[] = [],
): ProjectHomeIssue[] {
  const rows = new Map<string, { issue: SourceIssue; lanes: Map<string, IssueLaneLink>; prs: Map<string, PrSummary> }>();
  for (const extra of extraIssues) {
    rows.set(extra.key, { issue: extra, lanes: new Map(), prs: new Map() });
  }
  for (const { pin, lanes, prs } of reports) {
    const machineId = machineFor(pin);
    const byLane = new Map<string, PrSummary[]>();
    for (const pr of prs ?? []) {
      const matched = byLane.get(pr.laneId);
      if (matched) matched.push(pr);
      else byLane.set(pr.laneId, [pr]);
    }
    for (const lane of lanes ?? []) {
      const key = `${pin.key}:${lane.id}`;
      for (const issue of laneIssues(lane)) {
        const found = rows.get(issue.key) ?? { issue, lanes: new Map(), prs: new Map() };
        if (issue.updatedAt > found.issue.updatedAt) found.issue = { ...found.issue, ...issue };
        found.lanes.set(key, { lane, pin, machineId, key });
        for (const pr of byLane.get(lane.id) ?? []) {
          const previous = found.prs.get(pr.githubUrl);
          if (!previous || pr.updatedAt > previous.updatedAt) found.prs.set(pr.githubUrl, pr);
        }
        rows.set(issue.key, found);
      }
    }
  }
  return [...rows.values()]
    .map(({ issue, lanes, prs }) => ({ ...issue, lanes: [...lanes.values()], prs: [...prs.values()] }))
    .sort((a, b) => Number(a.completed) - Number(b.completed) || (a.due ?? "9999").localeCompare(b.due ?? "9999") || a.label.localeCompare(b.label));
}

// ── Dashboard View Models ───────────────────────────────────────────

// ── View models ─────────────────────────────────────────────────────

export type DashboardChat = {
  id: string;
  sessionId: string;
  title: string;
  laneId: string;
  laneName: string;
  machineName: string;
  machineKind: MachineKind;
  state: "needs_you" | "running" | "idle";
  /** The chat's provider ("claude", "codex"…), or null for a terminal CLI. */
  provider: string | null;
  lastActivityAt: number;
  /** When the chat started: the stable sort key, so rows do not jump while a chat prints. */
  startedAt: number;
  preview: string | null;
  /** True for a chat on this machine (it opens in place). */
  local: boolean;
};

export type DashboardPr = {
  id: string;
  number: number;
  title: string;
  state: PrVisualState;
  author: string | null;
  isMine: boolean;
  checks: ChecksSummary | null;
  checksStatus: "passing" | "failing" | "pending" | "none";
  reviewStatus: "none" | "requested" | "approved" | "changes_requested";
  additions: number | null;
  deletions: number | null;
  updatedAt: number;
  mergedAt: number | null;
  laneName: string | null;
  url: string | null;
  /** The pull request ADE tracks, when a lane of this project has it. */
  tracked: PrSummary | null;
};

export type DashboardLane = {
  id: string;
  /** What the UI calls the lane (`laneDisplayName`): the main checkout reads "Main checkout". */
  label: string;
  branch: string;
  machineName: string;
  machineKind: MachineKind;
  ahead: number;
  behind: number;
  dirty: boolean;
  changedFiles: number;
  rebasing: boolean;
  color: string | null;
  primary: boolean;
  lastCommitAt: number | null;
  local: boolean;
};

export type DashboardUsageDay = {
  date: string;
  tokens: number;
  cost: number;
  sessions: number;
  commits: number;
  prs: number;
  insertions: number;
  deletions: number;
};

export type ProjectDashboardSnapshot = {
  projectName: string;
  projectRoot: string | null;
  defaultBranch: string;
  chats: DashboardChat[];
  lanes: DashboardLane[];
  issues: ProjectHomeIssue[];
  prs: { open: DashboardPr[]; merged: DashboardPr[]; viewer: string | null; loaded: boolean; error: string | null };
  /** Pull requests waiting on the person's review (the Activity stream's requests, then others' open ones). */
  reviewQueue: DashboardPr[];
  /** Null while the stats load or when this machine cannot give them. */
  usage: DashboardUsageDay[] | null;
  feed: HomeFeedEvent[];
};

// ── Context ─────────────────────────────────────────────────────────

export type ProjectDashboardActions = {
  openPr: (pr: DashboardPr) => void;
  openLane: (laneId: string) => void;
  openChat: (sessionId: string) => void;
  openIssue: (issue: ProjectHomeIssue) => void;
  openRoute: (route: string) => void;
  openUrl: (url: string) => void;
  fillPrompt: (text: string, context?: DraftContextAttachment | null) => void;
};

export type ProjectDashboardDataContextValue = {
  snapshot: ProjectDashboardSnapshot | null;
  actions: ProjectDashboardActions;
  /** True while the page is in view. Widgets with reads of their own read and refresh only then; animations stop otherwise. */
  active: boolean;
  /** Changes once a minute while the page is in view, so "4m ago" stays true without a timer in every row. */
  minute: number;
};

const ProjectDashboardDataContext = createContext<ProjectDashboardDataContextValue | null>(null);

export const ProjectDashboardDataProvider = ProjectDashboardDataContext.Provider;

type SnapshotArgs = Parameters<typeof useProjectDashboardSnapshot>[0];

/**
 * Holds the page data and gives it to the widgets. A data update re-renders
 * this scope and the widgets that read it, never the prompt box: `children`
 * keeps its identity from the page.
 */
export function ProjectDashboardDataScope({ args, actions, children }: { args: SnapshotArgs; actions: ProjectDashboardActions; children: ReactNode }) {
  const snapshot = useProjectDashboardSnapshot(args);
  const minute = useMinuteTick(args.enabled && args.active);
  const value = useMemo(() => ({ snapshot, actions, active: args.active, minute }), [snapshot, actions, args.active, minute]);
  return createElement(ProjectDashboardDataContext.Provider, { value }, children);
}

function useMinuteTick(running: boolean): number {
  const [minute, setMinute] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    if (!running) return undefined;
    const tick = () => {
      if (document.visibilityState === "visible") setMinute(Math.floor(Date.now() / 60_000));
    };
    tick();
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [running]);
  return minute;
}

/**
 * Runs `load` when a widget with its own read mounts in view, when the page
 * comes back into view, and when the window regains focus, at most once per
 * `minIntervalMs`. Nothing runs while the page is hidden.
 */
export function useActiveRefresh(load: () => void, active: boolean, key: unknown, minIntervalMs = 30_000): void {
  const loadRef = useRef(load);
  loadRef.current = load;
  const lastRef = useRef<{ at: number; key: unknown } | null>(null);
  useEffect(() => {
    if (!active) return undefined;
    const run = () => {
      const last = lastRef.current;
      if (last && last.key === key && Date.now() - last.at < minIntervalMs) return;
      lastRef.current = { at: Date.now(), key };
      loadRef.current();
    };
    run();
    window.addEventListener("focus", run);
    return () => window.removeEventListener("focus", run);
  }, [active, key, minIntervalMs]);
}

export function useProjectDashboardData(): ProjectDashboardDataContextValue {
  const ctx = useContext(ProjectDashboardDataContext);
  if (!ctx) throw new Error("useProjectDashboardData must be used inside ProjectDashboardDataProvider");
  return ctx;
}

// ── Builders (pure) ─────────────────────────────────────────────────

function epoch(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function chatFromSession(
  session: TerminalSessionSummary,
  machineName: string,
  machineKind: MachineKind,
  local: boolean,
): DashboardChat | null {
  if (session.archivedAt) return null;
  const input = canonicalInputFromSummary(session);
  const bucket = sessionStatusBucket(input);
  if (bucket === "ended") return null;
  const needsYou = sessionNeedsYou(input);
  const state: DashboardChat["state"] = needsYou ? "needs_you" : bucket === "running" ? "running" : "idle";
  // Only live work belongs here: a settled chat is history, not "working now".
  if (state === "idle") return null;
  return {
    id: `${local ? "here" : machineName}:${session.id}`,
    sessionId: session.id,
    title: session.title || "Untitled chat",
    laneId: session.laneId,
    laneName: sessionLaneDisplayName(session),
    machineName,
    machineKind,
    state,
    provider: providerFromChatToolType(session.toolType) ?? null,
    lastActivityAt: epoch(session.lastActivityAt) ?? epoch(session.startedAt) ?? 0,
    startedAt: epoch(session.startedAt) ?? 0,
    preview: session.lastOutputPreview?.trim() || null,
    local,
  };
}

function laneFromSummary(lane: LaneSummary, machineName: string, machineKind: MachineKind, local: boolean): DashboardLane | null {
  if (lane.archivedAt) return null;
  return {
    id: lane.id,
    label: laneDisplayName(lane),
    branch: lane.branchRef.replace(/^refs\/heads\//, ""),
    machineName,
    machineKind,
    ahead: lane.status?.ahead ?? 0,
    behind: lane.status?.behind ?? 0,
    dirty: Boolean(lane.status?.dirty),
    changedFiles: lane.status?.changedFileCount ?? 0,
    rebasing: Boolean(lane.status?.rebaseInProgress),
    color: lane.color,
    primary: lane.laneType === "primary",
    lastCommitAt: epoch(lane.status?.lastCommitAt ?? lane.lastCommitAt ?? null),
    local,
  };
}

function checksFrom(status: PrSummary["checksStatus"] | undefined): { summary: ChecksSummary | null; status: DashboardPr["checksStatus"] } {
  if (status === "passing") return { summary: { passed: 1, failed: 0, pending: 0 }, status: "passing" };
  if (status === "failing") return { summary: { passed: 0, failed: 1, pending: 0 }, status: "failing" };
  if (status === "pending") return { summary: { passed: 0, failed: 0, pending: 1 }, status: "pending" };
  return { summary: null, status: "none" };
}

export function prFromHome(pr: HomePr, viewer: string | null): DashboardPr {
  const tracked = pr.tracked;
  const review = tracked?.reviewStatus ?? "none";
  const checks = checksFrom(tracked?.checksStatus);
  const state: PrVisualState = pr.state === "merged"
    ? "merged"
    : pr.state === "closed"
      ? "closed"
      : pr.isDraft || pr.state === "draft"
        ? "draft"
        : review === "approved"
          ? "approved"
          : review === "changes_requested"
            ? "changes"
            : "open";
  return {
    id: pr.id,
    number: pr.number,
    title: pr.title,
    state,
    author: pr.author,
    isMine: tracked != null || (viewer != null && pr.author === viewer),
    checks: checks.summary,
    checksStatus: checks.status,
    reviewStatus: review,
    additions: pr.additions ?? tracked?.additions ?? null,
    deletions: pr.deletions ?? tracked?.deletions ?? null,
    updatedAt: epoch(pr.updatedAt) ?? 0,
    mergedAt: epoch(pr.mergedAt),
    laneName: pr.laneName,
    url: pr.htmlUrl ?? tracked?.githubUrl ?? null,
    tracked,
  };
}

function usageDays(stats: AdeUsageStats | null): DashboardUsageDay[] | null {
  if (!stats) return null;
  return stats.daily.map((point: AdeUsageDailyPoint) => ({
    date: point.date,
    tokens: point.totalTokens,
    cost: Object.values(point.byProvider ?? {}).reduce((sum, provider) => sum + (provider?.costUsd ?? 0), 0),
    sessions: point.sessions,
    commits: Math.max(point.commits, point.githubCommits ?? 0),
    prs: Math.max(point.prs, point.githubPrs ?? 0),
    insertions: point.insertions,
    deletions: point.deletions,
  }));
}

/** Folds the path so a Windows checkout matches in any case. */
function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  const left = norm(a);
  const right = norm(b);
  return left === right || (/^[a-z]:/i.test(left) && left.toLowerCase() === right.toLowerCase());
}

// ── Loaders ─────────────────────────────────────────────────────────

/** This project's usage, per day: `scope: "project"` keeps only its chats' tokens. Reloads on usage updates. */
function useProjectUsageStats(active: boolean, projectRoot: string | null): AdeUsageStats | null {
  const [stats, setStats] = useState<AdeUsageStats | null>(null);
  const requestRef = useRef(0);
  useEffect(() => {
    setStats(null);
    const getStats = window.ade?.usage?.getAdeStats;
    if (!active || !projectRoot || !getStats) return undefined;
    const load = () => {
      const request = ++requestRef.current;
      getStats({ preset: "all", scope: "project" })
        .then((result) => {
          if (requestRef.current === request) setStats(result ?? null);
        })
        .catch(() => undefined);
    };
    load();
    const unsubscribe = window.ade?.usage?.onUpdate?.(load);
    return () => {
      requestRef.current += 1;
      unsubscribe?.();
    };
  }, [active, projectRoot]);
  return stats;
}

const NO_SESSIONS: readonly TerminalSessionSummary[] = [];
type AppStateMachines = Record<string, CrossMachineMachineLanes>;
const NO_MACHINES: AppStateMachines = {};
type ActivityItems = Record<string, AttentionItem>;
const NO_ITEMS: ActivityItems = {};

/**
 * The page's shared data. `enabled` is false in Focus (nothing loads) and
 * while an open chat covers the page. `widgets` names the domains to load.
 */
export function useProjectDashboardSnapshot(args: {
  enabled: boolean;
  /** The page is in view. While it is not, the in-memory lists are held where they were (no re-render per chat update). */
  active: boolean;
  projectKey: string;
  projectName: string;
  projectRoot: string | null;
  defaultBranch: string;
  thisMachineName: string;
  lanes: readonly LaneSummary[];
  widgets: readonly ProjectWidgetItem[];
}): ProjectDashboardSnapshot | null {
  const { enabled, active, projectKey, projectName, projectRoot, defaultBranch, thisMachineName, lanes, widgets } = args;
  const live = enabled && active;
  const domains = useMemo(() => {
    const set = new Set<DataDomain>();
    if (!enabled) return set;
    for (const item of widgets) for (const domain of PROJECT_WIDGET_CATALOG[item.type]?.dataDomains ?? []) set.add(domain);
    return set;
  }, [enabled, widgets]);

  const projectBinding = useAppStore((s) => s.projectBinding);
  // Each list is read live only while the page is in view; hidden, the last
  // value holds, so a streaming chat elsewhere does not re-render the widgets.
  const heldSessions = useRef<readonly TerminalSessionSummary[]>(NO_SESSIONS);
  const localSessions = useAppStore((s) => (live ? s.sessionsCacheByProject[projectKey] ?? NO_SESSIONS : heldSessions.current));
  heldSessions.current = localSessions;
  const heldMachines = useRef<AppStateMachines>(NO_MACHINES);
  const crossMachine = useRootAppStore((s) => (live ? s.crossMachineLanesByMachineId ?? NO_MACHINES : heldMachines.current));
  heldMachines.current = crossMachine;
  const heldItems = useRef<ActivityItems>(NO_ITEMS);
  const activityItems = useActivityStore((s) => (live ? s.itemsById : heldItems.current));
  heldItems.current = activityItems;
  const prs = usePullRequests(domains.has("prs") ? projectRoot : null);
  const stats = useProjectUsageStats(domains.has("usage"), projectRoot);

  const localKind: MachineKind = projectBinding?.kind === "remote" ? "remote" : "local";
  const localName = projectBinding?.kind === "remote" ? projectBinding.runtimeName || "Remote" : thisMachineName;

  const others = useMemo(
    () => Object.values(crossMachine ?? {}).filter((entry) => entry && entry.binding?.key !== projectBinding?.key && !entry.computerGone),
    [crossMachine, projectBinding?.key],
  );

  const laneRows = useMemo(() => {
    if (!enabled) return [];
    const rows: DashboardLane[] = [];
    for (const lane of lanes) {
      const row = laneFromSummary(lane, localName, localKind, true);
      if (row) rows.push(row);
    }
    for (const entry of others) {
      const kind: MachineKind = entry.binding && entry.binding.kind === "remote" && /cloud/i.test(entry.machineName) ? "cloud" : "remote";
      for (const lane of entry.lanes ?? []) {
        const row = laneFromSummary(lane, entry.machineName, kind, false);
        if (row) rows.push(row);
      }
    }
    // Lanes with unsaved work or behind main first, then the newest commit.
    return rows.sort((a, b) =>
      Number(b.dirty || b.behind > 0) - Number(a.dirty || a.behind > 0)
      || Number(a.primary) - Number(b.primary)
      || (b.lastCommitAt ?? 0) - (a.lastCommitAt ?? 0));
  }, [enabled, lanes, others, localName, localKind]);

  const chatRows = useMemo(() => {
    if (!enabled) return [];
    const rows: DashboardChat[] = [];
    for (const session of localSessions) {
      const row = chatFromSession(session, localName, localKind, true);
      if (row) rows.push(row);
    }
    for (const entry of others) {
      if (!entry.online) continue;
      for (const session of entry.sessions ?? []) {
        const row = chatFromSession(session, entry.machineName, "remote", false);
        if (row) rows.push(row);
      }
    }
    // Waiting on you first, then the newest chat. Not by last activity: that
    // moves with every line a chat prints, and the rows would jump.
    return rows.sort((a, b) => Number(b.state === "needs_you") - Number(a.state === "needs_you") || b.startedAt - a.startedAt || a.id.localeCompare(b.id));
  }, [enabled, localSessions, others, localName, localKind]);

  const issues = useMemo(() => {
    if (!enabled || !domains.has("issues")) return [];
    const reports: ProjectHomeReport[] = [];
    if (projectBinding) reports.push({ pin: projectBinding, lanes: [...lanes], chats: null, prs: null, asOf: Date.now() });
    for (const entry of others) {
      if (!entry.binding || !entry.lanes?.length) continue;
      reports.push({ pin: entry.binding, lanes: entry.lanes, chats: null, prs: entry.prs?.length ? entry.prs : null, asOf: entry.lastSyncedAtMs ?? Date.now() });
    }
    return mergeProjectHomeIssues(reports, (pin) => (pin.kind === "remote" ? pin.targetId : "this-machine")).filter((issue) => !issue.completed);
  }, [enabled, domains, projectBinding, lanes, others]);

  const prRows = useMemo(() => {
    const viewer = prs.viewer;
    return {
      open: prs.open.map((pr) => prFromHome(pr, viewer)),
      merged: prs.recent.map((pr) => prFromHome(pr, viewer)),
      viewer,
      loaded: prs.loaded,
      error: prs.error,
    };
  }, [prs.open, prs.recent, prs.viewer, prs.loaded, prs.error]);

  const projectItems = useMemo(() => {
    if (!enabled) return [];
    return Object.values(activityItems).filter((item) => !item.dismissedAt && (
      samePath(item.project.rootPath, projectRoot)
      || (projectBinding?.kind === "remote" && samePath(item.project.rootPath, projectBinding.rootPath))
    ));
  }, [enabled, activityItems, projectRoot, projectBinding]);

  const reviewQueue = useMemo(() => {
    if (!domains.has("prs")) return [];
    const requested = new Set<number>();
    for (const item of projectItems) {
      if (item.kind !== "pull_request" || item.phase !== "review_requested") continue;
      const destination = item.destination.kind === "pull_request" ? item.destination : null;
      if (destination?.number != null) requested.add(destination.number);
    }
    // Asked of you first; then other people's open pull requests (no drafts, no bots).
    return prRows.open
      .filter((pr) => requested.has(pr.number) || (!pr.isMine && pr.state !== "draft" && !/\[bot\]$|-bot$|^dependabot|^renovate/i.test(pr.author ?? "")))
      .sort((a, b) => Number(requested.has(b.number)) - Number(requested.has(a.number)) || a.updatedAt - b.updatedAt);
  }, [domains, projectItems, prRows.open]);

  const feed = useMemo(() => {
    if (!domains.has("feed")) return [];
    return mergeFeed(feedFromAttention(projectItems), feedFromProjectPrs(prs.recent, projectName, projectRoot)).slice(0, 60);
  }, [domains, projectItems, prs.recent, projectName, projectRoot]);

  const usage = useMemo(() => usageDays(stats), [stats]);

  return useMemo(() => {
    if (!enabled) return null;
    return {
      projectName,
      projectRoot,
      defaultBranch,
      chats: chatRows,
      lanes: laneRows,
      issues,
      prs: prRows,
      reviewQueue,
      usage,
      feed,
    };
  }, [enabled, projectName, projectRoot, defaultBranch, chatRows, laneRows, issues, prRows, reviewQueue, usage, feed]);
}
