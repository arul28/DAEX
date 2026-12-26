import { Component, createContext, createElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from "react";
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
import { arePathsEqual } from "../../lib/pathUtils";
import { canonicalInputFromSummary, sessionNeedsYou, sessionStatusBucket } from "../../lib/terminalAttention";
import { isMachineNeedsUpdateError, isUnavailableOnConnectedHostMessage, isUnknownAdeActionMessage, isUnsupportedAdeActionError } from "../../../shared/codedError";
import { isRelayHostOfflineError, isRemoteMachineAwayError } from "../../../shared/runtimeErrors";
import { captureError } from "../../../shared/sentry/capture";
import { isWindowFocused, subscribeWindowFocus } from "../../lib/windowFocus";
import { deleteAccountOwnedKeys, isReadStillOwned, registerAccountOwnedCache, useAccountOwnedReadEpoch } from "../../state/accountOwnedCaches";
import { accountReadStamp } from "../../state/accountScopedStorage";
import { useActivityStore } from "../../state/activityStore";
import { useAppStore, useRootAppStore, type CrossMachineMachineLanes } from "../../state/appStore";
import { useMachinesWithoutUpstream } from "../../state/upstreamLanes";
import { feedFromAttention, feedFromProjectPrs, mergeFeed, type HomeFeedEvent } from "../home/homeFeed";
import { usePullRequests, type HomePr, type HomePullRequests } from "../projects/ProjectWelcomeHome";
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

// ── Issues across machines (the merge from #2913) ─────────────────

/** One machine's copy of the project: its lanes, and the PRs it tracks. */
type ProjectHomeReport = {
  pin: OpenProjectBinding;
  lanes: readonly LaneSummary[];
  prs: readonly PrSummary[];
};

type SourceIssue = {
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
  due?: string | null;
  updatedAt: string;
};

/** An issue, once for every tracker it appears in, with the lanes (on any machine) and PRs linked to it. */
export type ProjectHomeIssue = SourceIssue & { lanes: LaneSummary[]; prs: PrSummary[] };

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
      due: typeof issue.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(issue.dueDate)
        ? issue.dueDate
        : issue.dueDate === null
          ? null
          : undefined,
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
      updatedAt: issue.updatedAt,
    })),
  ];
}

function mergeProjectHomeIssues(reports: readonly ProjectHomeReport[]): ProjectHomeIssue[] {
  const rows = new Map<string, { issue: SourceIssue; lanes: Map<string, LaneSummary>; prs: Map<string, PrSummary> }>();
  for (const { pin, lanes, prs } of reports) {
    const byLane = new Map<string, PrSummary[]>();
    for (const pr of prs) {
      const matched = byLane.get(pr.laneId);
      if (matched) matched.push(pr);
      else byLane.set(pr.laneId, [pr]);
    }
    for (const lane of lanes) {
      const key = `${pin.key}:${lane.id}`;
      for (const issue of laneIssues(lane)) {
        const found = rows.get(issue.key) ?? { issue, lanes: new Map(), prs: new Map() };
        if (issue.updatedAt > found.issue.updatedAt) found.issue = { ...found.issue, ...issue };
        found.lanes.set(key, lane);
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
  /** The cross-machine slot of a lane on another machine, for its Lanes tab link; null on the tab's own machine. */
  machineId: string | null;
  /** The stored name, to match the pull request a lane is linked to by name (`linkedLaneName`). */
  storedName: string;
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
  defaultBranch: string;
  chats: DashboardChat[];
  lanes: DashboardLane[];
  issues: ProjectHomeIssue[];
  prs: { open: DashboardPr[]; merged: DashboardPr[]; loaded: boolean; error: string | null };
  /** Pull requests waiting on the person's review (the Activity stream's requests, then others' open ones). */
  reviewQueue: DashboardPr[];
  /** Null while the stats load or when this machine cannot give them. */
  usage: DashboardUsageDay[] | null;
  usageFailed: boolean;
  feed: HomeFeedEvent[];
};

// ── Context ─────────────────────────────────────────────────────────

export type ProjectDashboardActions = {
  openPr: (pr: DashboardPr) => void;
  /** `machineId`: the lane's cross-machine slot, for a lane on another machine. */
  openLane: (laneId: string, machineId?: string | null) => void;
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
  /** The page's data failed (a bug in it); widgets show "could not load" and `retry` tries again. */
  failed: boolean;
  retry: () => void;
};

const NO_ACTIONS: ProjectDashboardActions = {
  openPr: () => undefined,
  openLane: () => undefined,
  openChat: () => undefined,
  openIssue: () => undefined,
  openRoute: () => undefined,
  openUrl: () => undefined,
  fillPrompt: () => undefined,
};
const NO_DATA: ProjectDashboardDataContextValue = { snapshot: null, actions: NO_ACTIONS, active: false, minute: 0, failed: false, retry: () => undefined };

/** The page's data as a small store, so the part that computes it can fail on its own (`DataPublisherBoundary`). */
type DataStore = {
  get: () => ProjectDashboardDataContextValue;
  set: (next: ProjectDashboardDataContextValue) => void;
  subscribe: (listener: () => void) => () => void;
};

function createDataStore(): DataStore {
  let value = NO_DATA;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const NO_STORE = createDataStore();
const ProjectDashboardDataContext = createContext<DataStore>(NO_STORE);

type SnapshotArgs = Parameters<typeof useProjectDashboardSnapshot>[0];

/** Computes the page data and publishes it. Renders nothing; a crash here never reaches the page around it. */
function DataPublisher({ args, actions, store, retry }: { args: SnapshotArgs; actions: ProjectDashboardActions; store: DataStore; retry: () => void }) {
  const snapshot = useProjectDashboardSnapshot(args);
  const minute = useMinuteTick(args.enabled && args.active);
  const value = useMemo(
    () => ({ snapshot, actions, active: args.active, minute, failed: false, retry }),
    [snapshot, actions, args.active, minute, retry],
  );
  useLayoutEffect(() => store.set(value), [store, value]);
  return null;
}

/**
 * If the page's data fails, only the publisher stops: the prompt box and the
 * rest of the page stay mounted (so a draft keeps its lane setup), and the
 * widgets show "could not load" with Retry. Reported once per failure.
 */
class DataPublisherBoundary extends Component<{ store: DataStore; children: (retry: () => void) => ReactNode }, { failed: boolean }> {
  state = { failed: false };
  private readonly retry = () => this.setState({ failed: false });
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    captureError(error, {
      tags: { surface: "project-dashboard" },
      fingerprint: ["project-dashboard", "data-scope-crashed"],
      extra: { componentStack: info.componentStack },
      handled: true,
    });
    this.props.store.set({ ...NO_DATA, failed: true, retry: this.retry });
  }
  render() {
    return this.state.failed ? null : this.props.children(this.retry);
  }
}

/**
 * Holds the page data and gives it to the widgets. A data update re-renders
 * only the widgets that read it, never the prompt box: `children` keeps its
 * identity from the page, and the data lives in a store beside it.
 */
export function ProjectDashboardDataScope({ args, actions, children }: { args: SnapshotArgs; actions: ProjectDashboardActions; children: ReactNode }) {
  const [store] = useState(createDataStore);
  return createElement(
    ProjectDashboardDataContext.Provider,
    { value: store },
    createElement(DataPublisherBoundary, { store, children: (retry: () => void) => createElement(DataPublisher, { args, actions, store, retry }) }),
    children,
  );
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

/** The project's machine runs an older DAEX that does not have this read yet. */
export function isOlderMachineReadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return isUnsupportedAdeActionError(error)
    || isMachineNeedsUpdateError(error)
    || isUnknownAdeActionMessage(message)
    || isUnavailableOnConnectedHostMessage(message);
}

/**
 * A read that fails because the project's machine is away, or runs an older
 * DAEX without this read, is an expected state, not a bug: the widget shows
 * it, and nothing is reported.
 */
function isExpectedReadFailure(error: unknown): boolean {
  return isOlderMachineReadError(error) || isRemoteMachineAwayError(error) || isRelayHostOfflineError(error);
}

/** Reads already reported this session: a read retries on focus, so only its first failure becomes an event. */
const reportedReads = new Set<string>();

/** Reports a widget read's failure once per read per session, grouped under one issue per read. */
function reportReadFailure(read: string, error: unknown): void {
  if (isExpectedReadFailure(error) || reportedReads.has(read)) return;
  reportedReads.add(read);
  captureError(error, {
    tags: { surface: "project-dashboard", read },
    fingerprint: ["project-dashboard", "read-failed", read],
    handled: true,
    level: "warning",
  });
}

export type PinnedRead<T> = {
  /** Null while the first read runs, after a project switch, and after the account's copies are dropped. */
  data: T | null;
  /** Set when the read failed; the last good answer, if any, stays in `data`. */
  failed: boolean;
  retry: () => void;
};

/**
 * One read a widget makes on its own (CI runs, proof, running servers),
 * through the project tab's pin.
 *
 * - Reads when the widget mounts in view, when the page comes back into view,
 *   and when the window regains focus, at most once per `minIntervalMs`.
 *   Nothing runs while the page is hidden.
 * - A late answer for an earlier project, or from before an account switch,
 *   is dropped. Another machine's answer is account data: it is cleared when
 *   the account's copies are dropped (sign-out, switch).
 * - A failure is reported once per read (`captureError`) and keeps the last
 *   good answer; the widget shows a short "could not load" line with Retry.
 */
/**
 * Widget reads shared by every place a widget shows on one page: the card,
 * its full view, and its preview in Add widget. One answer and one request in
 * flight per read, project copy and account; a fresh answer is reused for
 * `minIntervalMs`. Another machine's answers are account data: dropped with
 * the account's copies (sign-out, switch).
 */
/** `copyKey`: the project copy the answer came from; only another machine's copies are account data. */
type SharedRead = { copyKey: string | null; at: number; data?: unknown; failed?: boolean; promise?: Promise<unknown> };
const sharedReads = new Map<string, SharedRead>();
/** Every mounted reader of a key, told when its shared answer changes (a Retry in the full view also updates the card). */
const sharedReadListeners = new Map<string, Set<() => void>>();
const SHARED_READS_MAX = 32;
// Only another machine's answers go with the account; this computer's stay
// (their cards keep showing, and nothing would read them again until focus).
registerAccountOwnedCache("projectDashboard: widget reads", () => {
  deleteAccountOwnedKeys(sharedReads, (key) => sharedReads.get(key)?.copyKey ?? null);
  for (const [key, listeners] of sharedReadListeners) {
    if (sharedReads.has(key)) continue;
    for (const listener of listeners) listener();
  }
});

function setSharedRead(key: string, entry: SharedRead): void {
  sharedReads.set(key, entry);
  if (sharedReads.size > SHARED_READS_MAX) sharedReads.delete(sharedReads.keys().next().value as string);
  for (const listener of sharedReadListeners.get(key) ?? []) listener();
}

export function usePinnedActiveRead<T>(
  label: string,
  read: (pin: OpenProjectBinding | null) => Promise<T>,
  active: boolean,
  scopeKey: string,
  minIntervalMs = 30_000,
): PinnedRead<T> {
  const pin = useAppStore((s) => s.projectBinding);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const readRef = useRef(read);
  readRef.current = read;
  const copyKey = pin?.key ?? null;
  const epoch = useAccountOwnedReadEpoch(copyKey);
  const key = `${label}|${copyKey ?? ""}|${scopeKey}|${epoch}`;

  // The shared entry for this key: answer and failure, the same for every reader.
  const subscribe = useCallback((listener: () => void) => {
    let listeners = sharedReadListeners.get(key);
    if (!listeners) sharedReadListeners.set(key, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners!.delete(listener);
      if (listeners!.size === 0) sharedReadListeners.delete(key);
    };
  }, [key]);
  const getEntry = useCallback(() => sharedReads.get(key), [key]);
  const entry = useSyncExternalStore(subscribe, getEntry, getEntry);

  const run = useCallback((force: boolean) => {
    const current = sharedReads.get(key);
    // A fresh answer is reused, unless the last read failed: then it reads again.
    if (!force && !current?.failed && current?.data !== undefined && Date.now() - current.at < minIntervalMs) return;
    if (!force && current?.promise) return;
    const stamp = accountReadStamp();
    const promise = readRef.current(pinRef.current);
    setSharedRead(key, { copyKey, at: current?.at ?? 0, data: current?.data, failed: current?.failed, promise });
    promise.then(
      (data) => {
        if (sharedReads.get(key)?.promise !== promise || !isReadStillOwned(copyKey, stamp)) return;
        setSharedRead(key, { copyKey, at: Date.now(), data, failed: false });
      },
      (error: unknown) => {
        const latest = sharedReads.get(key);
        if (latest?.promise !== promise) return;
        // The last good answer stays, marked failed, so the widget can show it with Retry.
        setSharedRead(key, { copyKey, at: latest.at, data: latest.data, failed: true });
        reportReadFailure(label, error);
      },
    );
  }, [key, copyKey, label, minIntervalMs]);

  useEffect(() => {
    if (!active) return undefined;
    run(false);
    return subscribeWindowFocus(() => {
      if (isWindowFocused()) run(false);
    });
  }, [active, run]);

  const retry = useCallback(() => run(true), [run]);
  return { data: (entry?.data as T | undefined) ?? null, failed: entry?.failed === true && !entry.promise, retry };
}

export function useProjectDashboardData(): ProjectDashboardDataContextValue {
  const store = useContext(ProjectDashboardDataContext);
  return useSyncExternalStore(store.subscribe, store.get, store.get);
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
    local,
  };
}

type LaneMachineRef = { name: string; kind: MachineKind; local: boolean; machineId: string | null };

function laneFromSummary(lane: LaneSummary, machine: LaneMachineRef): DashboardLane | null {
  if (lane.archivedAt) return null;
  return {
    id: lane.id,
    label: laneDisplayName(lane),
    storedName: lane.name,
    branch: lane.branchRef.replace(/^refs\/heads\//, ""),
    machineName: machine.name,
    machineKind: machine.kind,
    ahead: lane.status?.ahead ?? 0,
    behind: lane.status?.behind ?? 0,
    dirty: Boolean(lane.status?.dirty),
    changedFiles: lane.status?.changedFileCount ?? 0,
    rebasing: Boolean(lane.status?.rebaseInProgress),
    color: lane.color,
    primary: lane.laneType === "primary",
    lastCommitAt: epoch(lane.status?.lastCommitAt ?? lane.lastCommitAt ?? null),
    local: machine.local,
    machineId: machine.machineId,
  };
}

function checksFrom(status: PrSummary["checksStatus"] | undefined): { summary: ChecksSummary | null; status: DashboardPr["checksStatus"] } {
  // A rollup only: the ring shows the state, and its label names it with no invented counts.
  if (status === "passing") return { summary: { passed: 1, failed: 0, pending: 0, label: "Checks passing" }, status: "passing" };
  if (status === "failing") return { summary: { passed: 0, failed: 1, pending: 0, label: "Checks failing" }, status: "failing" };
  if (status === "pending") return { summary: { passed: 0, failed: 0, pending: 1, label: "Checks running" }, status: "pending" };
  return { summary: null, status: "none" };
}

function prVisualState(pr: HomePr): PrVisualState {
  if (pr.state === "merged") return "merged";
  if (pr.state === "closed") return "closed";
  if (pr.isDraft || pr.state === "draft") return "draft";
  const review = pr.tracked?.reviewStatus;
  if (review === "approved") return "approved";
  if (review === "changes_requested") return "changes";
  return "open";
}

function prFromHome(pr: HomePr, viewer: string | null): DashboardPr {
  const tracked = pr.tracked;
  const checks = checksFrom(tracked?.checksStatus);
  const state = prVisualState(pr);
  return {
    id: pr.id,
    number: pr.number,
    title: pr.title,
    state,
    author: pr.author,
    isMine: tracked != null || (viewer != null && pr.author === viewer),
    checks: checks.summary,
    checksStatus: checks.status,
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

/** Windows paths match in any case and with either separator (`arePathsEqual`). */
function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && arePathsEqual(a, b));
}

// ── Loaders ─────────────────────────────────────────────────────────

/**
 * This project's usage, per day: `scope: "project"` keeps only its chats'
 * tokens. Reloads on usage updates while the page is in view; an update
 * while it is hidden waits until it is in view again.
 */
function useProjectUsageStats(enabled: boolean, live: boolean, projectRoot: string | null, pin: OpenProjectBinding | null): { stats: AdeUsageStats | null; failed: boolean } {
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const [state, setState] = useState<{ stats: AdeUsageStats | null; failed: boolean }>({ stats: null, failed: false });
  const requestRef = useRef(0);
  const liveRef = useRef(live);
  liveRef.current = live;
  const staleRef = useRef(false);
  const loadRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    setState({ stats: null, failed: false });
    staleRef.current = false;
    const getStats = window.ade?.usage?.getAdeStats;
    if (!enabled || !projectRoot || !getStats) {
      loadRef.current = () => undefined;
      return undefined;
    }
    const load = () => {
      const request = ++requestRef.current;
      // The project's own machine answers for its usage.
      getStats({ preset: "all", scope: "project" }, pinRef.current)
        .then((result) => {
          if (requestRef.current === request) setState({ stats: result ?? null, failed: false });
        })
        .catch((error: unknown) => {
          if (requestRef.current !== request) return;
          reportReadFailure("usage", error);
          setState((current) => ({ stats: current.stats, failed: true }));
        });
    };
    loadRef.current = load;
    // Set up while the page is hidden: the first read waits until it is in view.
    if (liveRef.current) load();
    else staleRef.current = true;
    const unsubscribe = window.ade?.usage?.onUpdate?.(() => {
      if (liveRef.current) load();
      else staleRef.current = true;
    });
    return () => {
      requestRef.current += 1;
      unsubscribe?.();
    };
  }, [enabled, projectRoot, pinKey]);
  useEffect(() => {
    if (!live || !staleRef.current) return;
    staleRef.current = false;
    loadRef.current();
  }, [live]);
  return state;
}

/**
 * Home's pull request loader, paused while the page is hidden: no PR-event
 * or focus reloads for a page nobody sees. The last answer is held, and on
 * return it stays on screen until the loader's next answer replaces it, so
 * the card never flashes empty.
 */
function useHeldPullRequests(projectRoot: string | null, live: boolean): HomePullRequests {
  const prs = usePullRequests(live ? projectRoot : null);
  const heldRef = useRef<{ root: string | null; value: HomePullRequests } | null>(null);
  // The loader's answer when the page came back into view (its empty, paused one).
  const resumedFromRef = useRef<HomePullRequests | null>(null);
  const wasLiveRef = useRef(live);
  if (live && !wasLiveRef.current) resumedFromRef.current = prs;
  wasLiveRef.current = live;
  if (live && prs !== resumedFromRef.current) {
    resumedFromRef.current = null;
    heldRef.current = { root: projectRoot, value: prs };
    return prs;
  }
  const held = heldRef.current;
  return held && held.root === projectRoot ? held.value : prs;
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
  // The union read only while it belongs to this project: during a project
  // switch the root store can still hold the previous project's machines.
  const crossMachine = useRootAppStore((s) => {
    if (!live) return heldMachines.current;
    if (s.crossMachineLaneScopeKey != null && s.crossMachineLaneScopeKey !== projectKey) return NO_MACHINES;
    return s.crossMachineLanesByMachineId ?? NO_MACHINES;
  });
  heldMachines.current = crossMachine;
  const projectMachines = useMachinesWithoutUpstream(crossMachine);
  const heldItems = useRef<ActivityItems>(NO_ITEMS);
  const activityItems = useActivityStore((s) => (live ? s.itemsById : heldItems.current));
  heldItems.current = activityItems;
  // Pull requests stay loaded while the page is hidden (the loader reloads on
  // PR events, debounced and shared with the PRs tab), so coming back shows
  // them at once instead of an empty card.
  const prs = useHeldPullRequests(domains.has("prs") ? projectRoot : null, live);
  const usageRead = useProjectUsageStats(domains.has("usage"), live, projectRoot, projectBinding);

  const localKind: MachineKind = projectBinding?.kind === "remote" ? "remote" : "local";
  const localName = projectBinding?.kind === "remote" ? projectBinding.runtimeName || "Remote" : thisMachineName;

  const others = useMemo(
    () => Object.values(projectMachines).filter((entry) => entry && entry.binding?.key !== projectBinding?.key && !entry.computerGone),
    [projectBinding?.key, projectMachines],
  );

  const laneRows = useMemo(() => {
    if (!enabled) return [];
    const rows: DashboardLane[] = [];
    const here: LaneMachineRef = { name: localName, kind: localKind, local: true, machineId: null };
    for (const lane of lanes) {
      const row = laneFromSummary(lane, here);
      if (row) rows.push(row);
    }
    for (const entry of others) {
      const kind: MachineKind = entry.binding && entry.binding.kind === "remote" && /cloud/i.test(entry.machineName) ? "cloud" : "remote";
      const there: LaneMachineRef = { name: entry.machineName, kind, local: false, machineId: entry.machineId };
      for (const lane of entry.lanes ?? []) {
        const row = laneFromSummary(lane, there);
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
    // The tab's own copy: the PRs its lanes track, from the PR read when it has run.
    const trackedHere = [...prs.open, ...prs.recent].flatMap((pr) => (pr.tracked ? [pr.tracked] : []));
    if (projectBinding) reports.push({ pin: projectBinding, lanes, prs: trackedHere });
    for (const entry of others) {
      if (!entry.binding || !entry.lanes?.length) continue;
      reports.push({ pin: entry.binding, lanes: entry.lanes, prs: entry.prs ?? [] });
    }
    return mergeProjectHomeIssues(reports).filter((issue) => !issue.completed);
  }, [enabled, domains, projectBinding, lanes, others, prs.open, prs.recent]);

  const prRows = useMemo(() => {
    const viewer = prs.viewer;
    return {
      open: prs.open.map((pr) => prFromHome(pr, viewer)),
      merged: prs.recent.map((pr) => prFromHome(pr, viewer)),
      loaded: prs.loaded,
      error: prs.error,
    };
  }, [prs.open, prs.recent, prs.viewer, prs.loaded, prs.error]);

  const projectItems = useMemo(() => {
    if (!enabled) return [];
    // The folder of one of the project's copies AND the same project name: two
    // machines can use one path (C:\work) for different repositories.
    // An item that names no project (an older publisher) falls back to the folder alone.
    const ours = projectName.trim().toLowerCase();
    const sameProject = (item: AttentionItem) => {
      const name = typeof item.project?.name === "string" ? item.project.name.trim().toLowerCase() : "";
      return !name || name === ours;
    };
    // The copies on other computers too, as the lanes and chats above.
    const roots = [projectRoot, projectBinding?.rootPath, ...others.map((entry) => entry.binding?.rootPath)];
    return Object.values(activityItems).filter((item) => !item.dismissedAt && item.project != null && sameProject(item)
      && roots.some((root) => samePath(item.project.rootPath, root)));
  }, [enabled, activityItems, others, projectRoot, projectBinding, projectName]);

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

  const usage = useMemo(() => usageDays(usageRead.stats), [usageRead.stats]);

  return useMemo(() => {
    if (!enabled) return null;
    return {
      projectName,
      defaultBranch,
      chats: chatRows,
      lanes: laneRows,
      issues,
      prs: prRows,
      reviewQueue,
      usage,
      usageFailed: usageRead.failed,
      feed,
    };
  }, [enabled, projectName, defaultBranch, chatRows, laneRows, issues, prRows, reviewQueue, usage, usageRead.failed, feed]);
}
