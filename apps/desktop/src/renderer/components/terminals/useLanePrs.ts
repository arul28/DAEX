import { useEffect, useMemo, useRef, useState } from "react";
import type { GitHubPrListItem, LaneSummary, PrSummary } from "../../../shared/types";
import { getGitHubSnapshotCoalesced, listPrsCoalesced } from "../../lib/prReadCache";
import { isFreshSince } from "../../lib/parkedFreshness";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { useProjectSidebarHeld } from "../app/projectSidebar/ProjectSidebarSlot";
import { isWebRuntimePinUnroutableError } from "../../webclient/adapter/runtimePinGuard";
import { selectActiveProjectRoot, selectActiveProjectStateKey, useAppStore, useRootAppStore } from "../../state/appStore";
import { useActiveRepositoryReader, useTabCopyPin } from "../../state/repositoryScope";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import {
  selectGithubLanePrTags,
  selectLanePrs,
} from "../lanes/lanePageModel";
import { prRouteCoordinatesKey } from "../prs/prsRouteState";
import { reconcileRowsById } from "../../lib/stableIdentity";
import { withListedPr } from "../../state/savedPullRequests";

type LanePrCoordinateInput = {
  repoOwner: string;
  repoName: string;
  githubPrNumber: number;
};

function lanePrCoordinateKey(pr: LanePrCoordinateInput): string {
  return prRouteCoordinatesKey({
    prNumber: pr.githubPrNumber,
    repoOwner: pr.repoOwner,
    repoName: pr.repoName,
  });
}

function githubItemToLanePr(item: GitHubPrListItem, laneId: string): PrSummary {
  return {
    id: item.linkedPrId ?? `gh:${item.repoOwner}/${item.repoName}#${item.githubPrNumber}`,
    laneId,
    projectId: "github-projection",
    repoOwner: item.repoOwner,
    repoName: item.repoName,
    githubPrNumber: item.githubPrNumber,
    githubUrl: item.githubUrl,
    githubNodeId: null,
    title: item.title,
    state: item.isDraft ? "draft" : item.state,
    baseBranch: item.baseBranch ?? "",
    headBranch: item.headBranch ?? "",
    // "none", not "not_run": the GitHub list endpoint carries no check data at
    // all, so we have observed nothing rather than observed an absence. Only a
    // rollup that actually looked at the commit may claim "not_run" (ADE-135).
    checksStatus: "none",
    reviewStatus: "none",
    additions: 0,
    deletions: 0,
    lastSyncedAt: null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    stack: item.stack ?? null,
    unmapped: item.linkedPrId == null ? true : undefined,
  };
}

/**
 * Key vocabulary for the lane→PR map.
 *
 * The invariant behind all three: lane ids are NOT unique across machines —
 * cross-machine handoff copies a lane, id included — so "which machine" is part
 * of the identity of a PR lookup. Every key is namespaced, so a key can only
 * ever mean one thing and no precedence rule has to be remembered. Nothing is
 * ever filed under a bare lane id; when the bare id doubled as "the bound
 * machine's answer", a foreign machine's PR could fill an id the bound machine
 * had not claimed and render on a bound-machine row, whose badge deep-links
 * into a PRs tab that cannot resolve it.
 */
export function lanePrCompositeKey(machineId: string, laneId: string): string {
  return `${machineId}:${laneId}`;
}

/** Alias for the bound machine, so purely-local render paths need no machine id. */
export function laneBoundMachineKey(laneId: string): string {
  return `bound:${laneId}`;
}

/** The union across every machine. */
export function laneAnyMachineKey(laneId: string): string {
  return `any:${laneId}`;
}

/**
 * Keep the previous build's objects wherever nothing changed. Every
 * `prs-updated` push and snapshot read brings fresh objects for every PR, so
 * without this one PR's status change hands every lane a new array and every
 * SessionCard re-renders. An unchanged PR keeps its object, a lane whose PRs
 * all stayed keeps its array, and a build with no change at all returns the
 * previous map.
 */
function shareWithPrevious(
  next: Map<string, PrSummary[]>,
  previous: Map<string, PrSummary[]> | undefined,
): Map<string, PrSummary[]> {
  if (!previous || previous.size === 0) return next;
  let everyLaneKept = next.size === previous.size;
  for (const [laneId, list] of next) {
    const previousList = previous.get(laneId);
    const shared = reconcileRowsById(previousList ?? NO_LANE_PRS, list);
    if (shared !== previousList) everyLaneKept = false;
    next.set(laneId, shared);
  }
  return everyLaneKept ? previous : next;
}

/**
 * The rows with GitHub's newer state on each bookmark (a resting lane's pull
 * request, `savedPullRequests.ts`): nobody else updates it. Matched by number
 * over the whole list, because the branch match leaves out pull requests from forks.
 */
function withListedBookmarks(prs: PrSummary[], githubPrs: GitHubPrListItem[]): PrSummary[] {
  if (githubPrs.length === 0 || !prs.some((pr) => pr.unmapped)) return prs;
  const listed = new Map(githubPrs.map((item) => [lanePrCoordinateKey(item), item]));
  return prs.map((pr) => {
    const item = pr.unmapped ? listed.get(lanePrCoordinateKey(pr)) : undefined;
    return item ? withListedPr(pr, item) : pr;
  });
}

export function buildLanePrsByLaneId(
  args: {
    lanes: LaneSummary[];
    prs: PrSummary[];
    githubPrs: GitHubPrListItem[];
  },
  /** The last build for the same machine: unchanged PRs and lanes keep its objects. */
  previous?: Map<string, PrSummary[]>,
): Map<string, PrSummary[]> {
  const byLane = new Map<string, PrSummary[]>();
  const prs = withListedBookmarks(args.prs, args.githubPrs);
  for (const lane of args.lanes) {
    const githubPrs = selectGithubLanePrTags(lane, args.githubPrs);
    const mapped = selectLanePrs(lane, prs)
      .map((pr) => ({
        ...pr,
        stack: githubPrs.find((githubPr) => (
          lanePrCoordinateKey(githubPr) === lanePrCoordinateKey(pr)
        ))?.stack
          ?? pr.stack
          ?? null,
      }));
    const mappedIds = new Set(mapped.map((pr) => pr.id));
    const mappedRepoPrKeys = new Set(mapped.map(lanePrCoordinateKey));
    const unmappedGithubPrs = githubPrs.filter((githubPr) => {
      const repoPrKey = lanePrCoordinateKey(githubPr);
      return !mappedIds.has(githubPr.linkedPrId ?? "") && !mappedRepoPrKeys.has(repoPrKey);
    });
    const combined = [
      ...mapped,
      ...unmappedGithubPrs.map((githubPr) => githubItemToLanePr(githubPr, lane.id)),
    ];
    if (combined.length > 0) byLane.set(lane.id, combined);
  }
  return shareWithPrevious(byLane, previous);
}

/** The only lookup that may ignore machine identity — the "has PR" filter chip. */
export function laneHasAnyPr(
  byLane: Map<string, PrSummary[]>,
  laneId: string,
): boolean {
  return (byLane.get(laneAnyMachineKey(laneId))?.length ?? 0) > 0;
}

/** One shared empty list, so a lane without PRs passes the same array every render. */
export const NO_LANE_PRS: PrSummary[] = [];

/** What every row on the tab's own machine renders. */
export function boundMachineLanePrs(
  byLane: Map<string, PrSummary[]>,
  laneId: string,
): PrSummary[] {
  return byLane.get(laneBoundMachineKey(laneId)) ?? NO_LANE_PRS;
}

/** What a foreign row renders — its own machine's answer, never another's. */
export function lanePrsForMachine(
  byLane: Map<string, PrSummary[]>,
  machineId: string,
  laneId: string,
): PrSummary[] {
  return byLane.get(lanePrCompositeKey(machineId, laneId)) ?? NO_LANE_PRS;
}

/**
 * Canonical current-branch PRs grouped by lane id. A coalesced mapped-PR read
 * and GitHub snapshot read cover both ADE-linked and GitHub-only PRs without
 * per-lane requests. The `prs-updated` push keeps both caches fresh.
 *
 * Extracted from SessionListPane so the Work session hook can answer the
 * "Has PR" chip filter from the same data the lane-header badge renders. The
 * underlying read is coalesced and the event subscription is idempotent, so
 * more than one caller costs a listener and nothing else.
 *
 * Cross-machine: a mapped PR row lives in the `.ade` database of the machine
 * that owns the lane, so the active binding's `listAll` can only ever answer for
 * its own machine — which is why a session on another machine used to show no PR
 * until the project tab was rebound to it. Each machine's rows arrive with its
 * union slice and are folded in here under `lanePrCompositeKey`. The GitHub
 * snapshot is deliberately NOT re-read per machine: it describes the repo, not a
 * machine, so the same snapshot joins correctly against every machine's lanes.
 */
export function useLanePrsByLaneId(): Map<string, PrSummary[]> {
  const projectRoot = useAppStore(selectActiveProjectRoot);
  const projectStateKey = useAppStore(selectActiveProjectStateKey);
  const pageShown = useProjectPageShown();
  const sidebarHeld = useProjectSidebarHeld();
  // Keep the visible Work sidebar live under History while staying detached on
  // parked project tabs.
  const isVisibleProject = useRootAppStore((state) => selectActiveProjectStateKey(state) === projectStateKey);
  const prFeedShown = pageShown || (sidebarHeld && isVisibleProject);
  const prFeedShownRef = useRef(prFeedShown);
  prFeedShownRef.current = prFeedShown;
  // The binding key keeps the snapshot's cache scope.
  const bindingKey = useAppStore((state) => state.projectBinding?.key ?? null);
  // The tab's lanes and their PR rows live on the tab's copy; GitHub is read
  // through the repository's reader copy.
  const tabCopyPin = useTabCopyPin();
  const readerPin = useActiveRepositoryReader(true);
  const pinsRef = useRef({ tabCopyPin, readerPin });
  pinsRef.current = { tabCopyPin, readerPin };
  const tabCopyPinKey = tabCopyPin?.key ?? null;
  const readerPinKey = readerPin?.key ?? null;
  const lanes = useAppStore((state) => state.lanes);
  const machines = useRootAppStore((state) => state.crossMachinePrsByMachineId);
  const [prs, setPrs] = useState<PrSummary[]>([]);
  const [githubPrs, setGithubPrs] = useState<GitHubPrListItem[]>([]);
  const lastReadRef = useRef<{ scopeKey: string; at: number } | null>(null);
  const detachedSinceReadRef = useRef(false);
  useEffect(() => {
    if (!prFeedShown && lastReadRef.current != null) {
      detachedSinceReadRef.current = true;
    }
  }, [prFeedShown]);
  useEffect(() => {
    // `window.ade.prs` is absent in some renders (e.g. tests with a partial
    // `window.ade` mock); no-op gracefully so the badge just doesn't render.
    // Parked project surfaces detach `prs.onEvent` so hidden tabs never poll `prs.list`.
    if (!window.ade?.prs || !prFeedShown) return;
    let cancelled = false;
    const { tabCopyPin: listPin, readerPin: snapshotPin } = pinsRef.current;
    const scopeKey = `${projectRoot ?? ""}\u0000${bindingKey ?? ""}\u0000${tabCopyPinKey ?? ""}\u0000${readerPinKey ?? ""}`;
    const readSnapshot = () => (snapshotPin
      ? getGitHubSnapshotCoalesced({}, { projectRoot, bindingKey, pin: snapshotPin })
      : Promise.resolve(null));
    const refresh = () => Promise.all([
      listPrsCoalesced({ projectRoot, pin: listPin }),
      readSnapshot(),
    ])
      .then(([list, snapshot]) => {
        if (cancelled) return;
        detachedSinceReadRef.current = false;
        lastReadRef.current = { scopeKey, at: Date.now() };
        setPrs(list);
        setGithubPrs(snapshot?.repoPullRequests ?? []);
      })
      .catch(() => {});
    if (
      detachedSinceReadRef.current
      || lastReadRef.current?.scopeKey !== scopeKey
      || !isFreshSince(lastReadRef.current.at)
    ) {
      void refresh();
    }
    const subscribe = (): (() => void) => {
      if (!listPin) return () => undefined;
      try {
        return window.ade.prs.onEvent((event) => {
          if (event.type !== "prs-updated") return;
          setPrs(event.prs);
          void readSnapshot()
            .then((snapshot) => {
              if (!cancelled) setGithubPrs(snapshot?.repoPullRequests ?? []);
            })
            .catch(() => {});
        }, listPin);
      } catch (error) {
        // ADE Web refuses a subscription for a machine it has no path to
        // (ADE-WEB-8). The list above still loaded; there are no live
        // updates for that machine, which is the honest answer.
        if (isWebRuntimePinUnroutableError(error)) return () => undefined;
        throw error;
      }
    };
    const unsubscribe = subscribe();
    return () => {
      cancelled = true;
      if (!prFeedShownRef.current && lastReadRef.current != null) {
        detachedSinceReadRef.current = true;
      }
      unsubscribe();
    };
  }, [prFeedShown, projectRoot, bindingKey, tabCopyPinKey, readerPinKey]);
  // Derived, not searched. `isEligibleMachineOption` excludes the tab's own
  // machine from the union, so looking it up in `machines` would always miss and
  // the composite key would never be filled — leaving correctness resting on
  // every bound-machine render path happening to use the alias. Deriving it
  // enforces the intent instead of relying on it.
  const boundMachineId = useAppStore((state) => (
    state.projectBinding?.kind === "remote"
      ? state.projectBinding.targetId
      : THIS_MACHINE_ID
  ));
  // The tab's own machine is answered by the read above, which is event-driven
  // and therefore fresher than the 30s union slice. It is never double-read:
  // `readMachine` is never called for this machine at all — `isEligibleMachineOption`
  // excludes it from the union. Memoized separately so chat churn (a new
  // `machines` identity every ~10s) does not rebuild it.
  const boundPreviousRef = useRef<Map<string, PrSummary[]> | undefined>(undefined);
  const boundBuilt = useMemo(() => {
    const built = buildLanePrsByLaneId({ lanes, prs, githubPrs }, boundPreviousRef.current);
    boundPreviousRef.current = built;
    return built;
  }, [githubPrs, lanes, prs]);
  // Per-machine memo. `mergeCrossMachineLanes` keeps `lanes`/`prs` reference-
  // stable across ticks that do not change them, so a machine whose CHATS
  // churned re-uses its built map instead of paying the rebuild. Without this
  // the whole union rebuilds on chat churn, on a hook two Work hot-path
  // consumers share.
  const perMachineCache = useRef(new Map<string, {
    lanes: LaneSummary[];
    prs: PrSummary[];
    githubPrs: GitHubPrListItem[];
    built: Map<string, PrSummary[]>;
  }>());
  return useMemo(() => {
    const byLane = new Map<string, PrSummary[]>();
    const file = (
      built: Map<string, PrSummary[]>,
      machineId: string,
      alias = false,
    ) => {
      for (const [laneId, list] of built) {
        byLane.set(lanePrCompositeKey(machineId, laneId), list);
        // The bound machine is filed twice: under its real id, and under a fixed
        // alias so purely-local render paths need no machine id at all.
        if (alias) byLane.set(laneBoundMachineKey(laneId), list);
        // First machine to answer a lane id owns the union key. Which one that
        // is does not matter — its only consumer is the "has a PR at all"
        // filter chip, and every rendering path reads a machine-scoped key.
        const anyKey = laneAnyMachineKey(laneId);
        if (!byLane.has(anyKey)) byLane.set(anyKey, list);
      }
    };

    file(boundBuilt, boundMachineId, true);

    const cache = perMachineCache.current;
    for (const machine of Object.values(machines)) {
      if (!machine.lanes.length) continue;
      const cached = cache.get(machine.machineId);
      const built = cached
        && cached.lanes === machine.lanes
        && cached.prs === machine.prs
        && cached.githubPrs === githubPrs
        ? cached.built
        : buildLanePrsByLaneId({ lanes: machine.lanes, prs: machine.prs, githubPrs }, cached?.built);
      cache.set(machine.machineId, {
        lanes: machine.lanes,
        prs: machine.prs,
        githubPrs,
        built,
      });
      file(built, machine.machineId);
    }
    for (const machineId of [...cache.keys()]) {
      if (!machines[machineId]) cache.delete(machineId);
    }
    return byLane;
  }, [boundBuilt, boundMachineId, githubPrs, machines]);
}
