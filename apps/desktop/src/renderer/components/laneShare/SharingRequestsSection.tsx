import React from "react";
import { GitBranch } from "@phosphor-icons/react";
import type { LaneShareGiverRequestView } from "../../../shared/types/laneShare";
import type { OpenProjectBinding, RemoteRuntimeConnectionStatus } from "../../../shared/types";
import type { AccountProjectView } from "../../../shared/accountProject";
import { BRAND } from "../../../shared/brand";
import { accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { sameRepository } from "../../../shared/repositoryAliases";
import { sameMachineKey } from "../../../shared/machineAddress";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { localProjectBindingForRoot, rootAppStoreApi, useAppStore, useRootAppStore } from "../../state/appStore";
import { useActiveRepositoryReader } from "../../state/repositoryScope";
import { useAccountProjectList, useThisMachineKey } from "../../state/accountProjectListStore";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { originUrlForBinding } from "../lanes/laneMachines";
import { ModernRows, ModernSection } from "../settings/primitives";
import { Banner } from "../ui/notice";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { formatLaneShareAgo, laneShareProblem, type LaneShareProblem } from "./laneShareModel";
import { forgetLaneShareRequest, laneShareListKey } from "./laneShareStore";
import { RolePicker } from "./LaneSharePanel";
import { LaneSharePrimaryWarning } from "./laneShareUi";
import {
  LaneShareAvatar,
  laneSharePresetOf,
  laneShareRequester,
  requireVisibleRecipient,
  laneShareRoleLabel,
  laneShareRoleOf,
  type LaneShareRole,
} from "./laneShareIdentity";
import "./sharingSettings.css";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useBoundRuntimeReady(): { boundKey: string | null; active: boolean; pin: OpenProjectBinding | null } {
  const boundKey = useAppStore((s) => s.projectBinding?.key ?? null);
  const activeKey = useRootAppStore((s) => s.projectBinding?.key ?? null);
  const tabActive = Boolean(boundKey) && boundKey === activeKey;
  const pin = useActiveRepositoryReader(tabActive);
  return { boundKey, active: tabActive && pin != null, pin };
}

/** Facts on one line, set apart by space (and their own icons), never a chain of dots. Empty parts are skipped. */
function RequestFacts({ parts }: { parts: Array<React.ReactNode | null | false | undefined> }) {
  const shown = parts.filter((part): part is React.ReactNode => part != null && part !== false && part !== "");
  if (shown.length === 0) return null;
  return (
    <span className="ade-shr-facts">
      {shown.map((part, index) => <span key={index} className="ade-shr-fact">{part}</span>)}
    </span>
  );
}

/** A project this window can reach now, and the computer and repository it is on. */
type ReachablePin = {
  pin: OpenProjectBinding;
  /** The account machine key of its computer, when known. */
  machineKey: string | null;
  /** The repository it holds (`repo:<host>/<owner>/<name>`), when known. */
  repoKey: string | null;
};

type RequestTopology = {
  activePin: OpenProjectBinding | null;
  thisMachineKey: string | null;
  connections: readonly RemoteRuntimeConnectionStatus[];
  projects: readonly AccountProjectView[] | null;
  machineNames: Readonly<Record<string, string>>;
};

function connectionOf(connections: readonly RemoteRuntimeConnectionStatus[], targetId: string): RemoteRuntimeConnectionStatus | null {
  return connections.find((entry) => entry.target.id === targetId) ?? null;
}

function connectionForMachine(connections: readonly RemoteRuntimeConnectionStatus[], machineKey: string): RemoteRuntimeConnectionStatus | null {
  return connections.find((entry) => sameMachineKey(entry.target.pairedMachine?.machineKey, machineKey)) ?? null;
}

/** This window's open projects (every tab, local and remote) whose computer answers now. */
function openTabPins(topology: RequestTopology): ReachablePin[] {
  const root = rootAppStoreApi.getState();
  const bindings: OpenProjectBinding[] = [];
  if (topology.activePin) bindings.push(topology.activePin);
  if (root.projectBinding) bindings.push(root.projectBinding);
  bindings.push(...root.openRemoteProjectTabs);
  for (const rootPath of root.openProjectTabRoots) {
    const info = root.projectInfoByRoot[rootPath];
    const binding = localProjectBindingForRoot(rootPath, info?.displayName ?? rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath);
    const origin = originUrlForBinding(binding);
    bindings.push(origin ? { ...binding, gitOriginUrl: origin } : binding);
  }
  const pins: ReachablePin[] = [];
  for (const binding of bindings) {
    // DAEX Cloud's tab answers through the account, not a computer's lane store.
    if (isAdeCloudBinding(binding)) continue;
    if (pins.some((entry) => entry.pin.key === binding.key)) continue;
    if (binding.kind === "local") {
      pins.push({ pin: binding, machineKey: topology.thisMachineKey, repoKey: accountRepoScopeKey(originUrlForBinding(binding)) });
      continue;
    }
    const connection = connectionOf(topology.connections, binding.targetId);
    if (connection?.state !== "connected") continue;
    const project = connection.projects.find((entry) => entry.projectId === binding.projectId);
    pins.push({
      pin: binding,
      machineKey: connection.target.pairedMachine?.machineKey ?? null,
      repoKey: accountRepoScopeKey(originUrlForBinding(binding) ?? project?.gitOriginUrl ?? null),
    });
  }
  return pins;
}

/**
 * Every copy of `request`'s project on its computer (main copy first) when no
 * open tab holds it, or all matching copies on that machine when multiple
 * checkouts exist so approve can fall back past a checkout that lacks the lane.
 */
function pinsForRequest(request: LaneShareGiverRequestView, topology: RequestTopology): ReachablePin[] {
  const projects = topology.projects;
  const project = projects?.find((entry) => sameRepository(entry.repoKey, request.repoKey, projects)) ?? null;
  if (topology.thisMachineKey && sameMachineKey(request.machineKey, topology.thisMachineKey)) {
    const copies = (project?.copies ?? [])
      .filter((copy) => sameMachineKey(copy.machineKey, topology.thisMachineKey))
      .sort((a, b) => Number(Boolean(b.isMain)) - Number(Boolean(a.isMain)));
    return copies.map((copy) => ({
      pin: localProjectBindingForRoot(copy.rootPath, project?.name ?? request.projectLabel ?? "Project"),
      machineKey: topology.thisMachineKey,
      repoKey: project?.repoKey ?? request.repoKey,
    }));
  }
  const connection = connectionForMachine(topology.connections, request.machineKey);
  if (connection?.state !== "connected") return [];
  const candidates = connection.projects
    .filter((entry) => entry.exists !== false && (
      (project != null && entry.accountProjectId === project.id)
      || sameRepository(accountRepoScopeKey(entry.gitOriginUrl), request.repoKey, projects)
    ))
    .sort((a, b) => Number(Boolean(b.isMain)) - Number(Boolean(a.isMain)));
  const target = connection.target;
  return candidates.map((found) => ({
    pin: {
      kind: "remote" as const,
      key: remoteProjectBindingKey(target.id, found.projectId),
      targetId: target.id,
      runtimeName: target.name,
      transport: target.transport ?? "paired",
      ...(target.hostname ? { hostname: target.hostname } : {}),
      projectId: found.projectId,
      rootPath: found.rootPath,
      displayName: found.displayName,
      gitOriginUrl: found.gitOriginUrl,
    },
    machineKey: target.pairedMachine?.machineKey ?? request.machineKey,
    repoKey: accountRepoScopeKey(found.gitOriginUrl) ?? request.repoKey,
  }));
}

/** The name of a computer of the account, or null when unnamed. */
function machineNameOf(machineKey: string, topology: RequestTopology): string | null {
  if (topology.thisMachineKey && sameMachineKey(machineKey, topology.thisMachineKey)) return THIS_MACHINE_NAME;
  const connection = connectionForMachine(topology.connections, machineKey);
  if (connection?.target.name) return connection.target.name;
  const named = Object.entries(topology.machineNames).find(([key]) => sameMachineKey(key, machineKey));
  return named?.[1] ?? null;
}

/**
 * How well a pin can answer a request: its own project on its own computer
 * is best; a wake ask can go through any computer of the owner's; a pin on
 * the right computer with no known repository may hold the lane.
 */
function answerScore(request: LaneShareGiverRequestView, route: ReachablePin, projects: readonly AccountProjectView[] | null): number {
  const sameMachine = route.machineKey != null && sameMachineKey(route.machineKey, request.machineKey);
  if (sameMachine && route.repoKey && sameRepository(route.repoKey, request.repoKey, projects)) return 3;
  if (request.kind === "wake") return sameMachine ? 2 : 1;
  if (sameMachine && !route.repoKey) return 0.5;
  return 0;
}

type RequestAnswer =
  | { kind: "here"; pins: readonly OpenProjectBinding[] }
  /** Its computer can't be reached: say which, and let a no go through any computer of the owner's. */
  | { kind: "away"; text: string; denyPin: OpenProjectBinding | null };

function storeLaneTypeFor(
  laneId: string,
  pins: readonly OpenProjectBinding[],
  activeBindingKey: string | null,
  activeLanes: readonly { id: string; laneType?: string | null }[],
  crossMachineSlices: Readonly<Record<string, { binding?: { key: string } | null; lanes: readonly { id: string; laneType?: string | null }[] }>>,
): string | null {
  for (const target of pins) {
    if (activeBindingKey && target.key === activeBindingKey) {
      const own = activeLanes.find((lane) => lane.id === laneId);
      if (own) return own.laneType ?? null;
    }
    for (const slice of Object.values(crossMachineSlices)) {
      if (slice.binding?.key === target.key) {
        const matched = slice.lanes.find((lane) => lane.id === laneId);
        if (matched) return matched.laneType ?? null;
      }
    }
  }
  const fallbackOwn = activeLanes.find((lane) => lane.id === laneId);
  if (fallbackOwn) return fallbackOwn.laneType ?? null;
  for (const slice of Object.values(crossMachineSlices)) {
    const found = slice.lanes.find((lane) => lane.id === laneId);
    if (found) return found.laneType ?? null;
  }
  return null;
}

export type RequestsSummary = {
  ready: boolean;
  count: number;
  failed: boolean;
  signedOut: boolean;
};

/**
 * People asking for a lane of yours (a knock link, an upgrade, a wake), on
 * any computer: the account directory's list. Each is answered through the
 * computer that holds its lane, wherever this window reaches it: an open
 * tab, a connected computer, or this computer's own copy of the project.
 */
export function RequestsForYou({ onSummary, reloadNonce = 0 }: { onSummary?: (summary: RequestsSummary) => void; reloadNonce?: number } = {}) {
  const { boundKey, active, pin } = useBoundRuntimeReady();
  const activePin = active ? pin : null;
  const activeLanes = useAppStore((s) => s.lanes);
  const crossMachineLanesByMachineId = useRootAppStore((s) => s.crossMachineLanesByMachineId);
  const thisMachineKey = useThisMachineKey(true);
  const { snapshot } = useRemoteConnectionSnapshot(true);
  const accountList = useAccountProjectList();
  const tabKeys = useRootAppStore((s) => [
    s.projectBinding?.key ?? "",
    ...s.openRemoteProjectTabs.map((tab) => tab.key),
    ...s.openProjectTabRoots,
  ].join("|"));

  const connections = React.useMemo(() => snapshot?.connections ?? [], [snapshot]);
  const topology = React.useMemo<RequestTopology>(() => ({
    activePin,
    thisMachineKey,
    connections,
    projects: accountList.state === "ready" ? accountList.projects : null,
    machineNames: accountList.machineNames ?? {},
  }), [accountList, activePin, connections, thisMachineKey]);
  const topologyRef = React.useRef(topology);
  topologyRef.current = topology;
  // Read again only when a computer comes or goes, a tab opens or closes, or the account list changes.
  const topologyKey = [
    activePin?.key ?? "",
    thisMachineKey ?? "",
    tabKeys,
    connections.filter((entry) => entry.state === "connected").map((entry) => `${entry.target.id}:${entry.projects.length}`).join(","),
    accountList.state,
    accountList.projects.length,
  ].join("\n");

  const [requests, setRequests] = React.useState<LaneShareGiverRequestView[] | null>(null);
  const [readProblem, setReadProblem] = React.useState<LaneShareProblem | null>(null);
  const [routes, setRoutes] = React.useState<ReadonlyMap<string, readonly OpenProjectBinding[]>>(() => new Map());
  const [primaryRequestIds, setPrimaryRequestIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [unresolvedLaneTypeIds, setUnresolvedLaneTypeIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [listened, setListened] = React.useState<readonly OpenProjectBinding[]>([]);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [line, setLine] = React.useState<{ text: string; tone: "ok" | "crit" | null } | null>(null);

  const loadSeq = React.useRef(0);
  const load = React.useCallback(async () => {
    const seq = ++loadSeq.current;
    const current = topologyRef.current;
    let account: LaneShareGiverRequestView[] | null = null;
    let accountProblem: LaneShareProblem | null = null;
    try {
      account = await window.ade.laneShareGuest.givenRequests();
    } catch (error) {
      accountProblem = laneShareProblem(error);
      logRendererDebugEvent("lane_share.requests_account_list_failed", { error: errorText(error) });
    }
    if (seq !== loadSeq.current) return;
    const pending = (account ?? []).filter((request) => request.state === "pending");

    // Every project this window reaches, plus every copy of a request's repo
    // on its computer so multiple checkouts on one machine can all be tried.
    const reachable = openTabPins(current);
    for (const request of pending) {
      for (const extra of pinsForRequest(request, current)) {
        if (!reachable.some((route) => route.pin.key === extra.pin.key)) reachable.push(extra);
      }
    }
    // Ask the computers that hold a request (and the tab's own, which also
    // shows requests the account list missed). With no account list, ask the tabs.
    const askedMachines = pending.map((request) => request.machineKey);
    const asked = account == null
      ? reachable
      : reachable.filter((route) => route.pin.key === current.activePin?.key
        || (route.machineKey != null && askedMachines.some((key) => sameMachineKey(key, route.machineKey)))
        || pending.some((request) => request.kind === "wake" && answerScore(request, route, current.projects) > 0));
    const answers = await Promise.allSettled(asked.map((route) => window.ade.laneShare.listRequests(route.pin)));
    if (seq !== loadSeq.current) return;

    const byId = new Map<string, LaneShareGiverRequestView>();
    for (const request of pending) byId.set(request.id, request);
    const candidatesById = new Map<string, Array<{ pin: OpenProjectBinding; score: number }>>();
    const fulfilledPins: OpenProjectBinding[] = [];
    answers.forEach((answer, index) => {
      const route = asked[index]!;
      if (answer.status === "rejected") {
        logRendererDebugEvent("lane_share.requests_runtime_list_failed", { kind: route.pin.kind, error: errorText(answer.reason) });
        return;
      }
      fulfilledPins.push(route.pin);
      for (const request of answer.value?.requests ?? []) {
        if (request.state !== "pending") continue;
        byId.set(request.id, request);
        // The computer listed it, so it is that computer's: its project scores by repository.
        const score = answerScore(request, { ...route, machineKey: route.machineKey ?? request.machineKey }, current.projects);
        if (score <= 0) continue;
        const list = candidatesById.get(request.id) ?? [];
        if (!list.some((entry) => entry.pin.key === route.pin.key)) list.push({ pin: route.pin, score });
        candidatesById.set(request.id, list);
      }
    });
    const nextRoutes = new Map<string, readonly OpenProjectBinding[]>();
    for (const [id, list] of candidatesById) {
      list.sort((a, b) => b.score - a.score);
      nextRoutes.set(id, list.map((entry) => entry.pin));
    }
    const sortedRequests = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
    const nextPrimaryIds = new Set<string>();
    const rootState = rootAppStoreApi.getState();
    const pinsToLookup = new Map<string, OpenProjectBinding>();
    const unresolvedRequests: LaneShareGiverRequestView[] = [];
    for (const request of sortedRequests) {
      if (request.kind === "wake") continue;
      const routedPins = nextRoutes.get(request.id);
      if (!routedPins || routedPins.length === 0) continue;
      const knownType = storeLaneTypeFor(
        request.laneId,
        routedPins,
        rootState.projectBinding?.key ?? null,
        rootState.lanes,
        rootState.crossMachineLanesByMachineId,
      );
      if (knownType != null) {
        if (knownType === "primary") nextPrimaryIds.add(request.id);
        continue;
      }
      unresolvedRequests.push(request);
      for (const target of routedPins) pinsToLookup.set(target.key, target);
    }
    const shouldLookupLanes = pinsToLookup.size > 0 && typeof window.ade.lanes?.list === "function";
    setRoutes(nextRoutes);
    setPrimaryRequestIds(nextPrimaryIds);
    setUnresolvedLaneTypeIds(shouldLookupLanes ? new Set(unresolvedRequests.map((entry) => entry.id)) : new Set());
    setListened(fulfilledPins);
    setReadProblem(account === null ? accountProblem : null);
    setRequests(sortedRequests);
    if (shouldLookupLanes) {
      const lookupPins = [...pinsToLookup.values()];
      void Promise.allSettled(lookupPins.map((target) => window.ade.lanes.list(undefined, target))).then((laneResults) => {
        if (seq !== loadSeq.current) return;
        const lanesByPinKey = new Map<string, readonly { id: string; laneType?: string | null }[]>();
        laneResults.forEach((result, index) => {
          if (result.status === "fulfilled" && Array.isArray(result.value)) {
            lanesByPinKey.set(lookupPins[index]!.key, result.value);
          }
        });
        const resolvedPrimaryIds = new Set(nextPrimaryIds);
        for (const request of unresolvedRequests) {
          const routedPins = nextRoutes.get(request.id) ?? [];
          let resolved = false;
          for (const target of routedPins) {
            const found = lanesByPinKey.get(target.key)?.find((lane) => lane.id === request.laneId);
            if (found) {
              resolved = true;
              if (found.laneType === "primary") resolvedPrimaryIds.add(request.id);
              break;
            }
          }
          // If the lookup failed or omitted this lane, treat it conservatively as primary
          // so Collaborate never drops the repository-root warning.
          if (!resolved) resolvedPrimaryIds.add(request.id);
        }
        setUnresolvedLaneTypeIds(new Set());
        if (resolvedPrimaryIds.size !== nextPrimaryIds.size) {
          setPrimaryRequestIds(resolvedPrimaryIds);
        }
      });
    }
  }, []);

  React.useEffect(() => {
    void load();
    return () => { loadSeq.current += 1; };
  }, [load, reloadNonce, topologyKey]);

  // New or answered requests on any computer asked: read again (once per burst).
  const listenKey = listened.map((entry) => entry.key).sort().join("|");
  React.useEffect(() => {
    if (listened.length === 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const offs: Array<() => void> = [];
    for (const target of listened) {
      try {
        offs.push(window.ade.laneShare.onEvent((event) => {
          if (event.type !== "lane_share_requests_changed" || timer) return;
          timer = setTimeout(() => {
            timer = null;
            void load();
          }, 300);
        }, target));
      } catch (error) {
        logRendererDebugEvent("lane_share.requests_events_unavailable", { kind: target.kind, error: errorText(error) });
      }
    }
    return () => {
      for (const off of offs) off();
      if (timer) clearTimeout(timer);
    };
    // `listenKey` carries the pins' identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listenKey, load]);

  const answerOf = (request: LaneShareGiverRequestView): RequestAnswer => {
    const routed = routes.get(request.id);
    if (routed && routed.length > 0) return { kind: "here", pins: routed };
    const name = machineNameOf(request.machineKey, topology);
    const connection = connectionForMachine(topology.connections, request.machineKey);
    const reachable = name === THIS_MACHINE_NAME || connection?.state === "connected";
    const text = request.kind === "wake"
      ? "No computer online to wake it"
      : reachable ? `Open ${request.projectLabel ?? "project"} on ${name === THIS_MACHINE_NAME ? "this computer" : name}`
        : name ? `${name} offline` : "Computer offline";
    // A no needs no lane: any reachable computer of this account can send it.
    const sameMachine = listened.find((entry) => {
      if (entry.kind !== "remote") return false;
      const conn = connectionOf(topology.connections, entry.targetId);
      return conn?.state === "connected" && sameMachineKey(conn.target.pairedMachine?.machineKey, request.machineKey);
    });
    const localTab = openTabPins(topology).find((route) => route.pin.kind === "local")?.pin ?? null;
    const denyPin = sameMachine ?? listened.find((entry) => entry.kind === "local") ?? localTab;
    return { kind: "away", text, denyPin };
  };

  const decide = async (request: LaneShareGiverRequestView, approve: boolean, targets: readonly OpenProjectBinding[], role?: LaneShareRole) => {
    const first = targets[0];
    if (!first || (approve && !requireVisibleRecipient(laneShareRequester(request).name))) return;
    setBusy(request.id);
    setLine(null);
    let usedTarget = first;
    try {
      let wake: string | null = null;
      if (approve) {
        const preset = role ? laneSharePresetOf(role) : request.wantedPreset ?? undefined;
        let lastError: unknown = null;
        let approved = false;
        // Multiple checkouts of the same repo on one machine can all list a request;
        // if the first checkout doesn't hold the lane (`not_found`), try the next one.
        for (let i = 0; i < targets.length; i += 1) {
          const candidate = targets[i]!;
          usedTarget = candidate;
          try {
            wake = (await window.ade.laneShare.approveRequest({ requestId: request.id, ...(preset ? { preset } : {}) }, candidate)).wake ?? null;
            approved = true;
            break;
          } catch (error) {
            lastError = error;
            if (i + 1 < targets.length && laneShareProblem(error, { pin: candidate }).code === "not_found") continue;
            throw error;
          }
        }
        if (!approved && lastError) throw lastError;
      } else {
        await window.ade.laneShare.denyRequest({ requestId: request.id }, first);
      }
      forgetLaneShareRequest(laneShareListKey(usedTarget, boundKey), request.id);
      if (usedTarget.key !== boundKey) forgetLaneShareRequest(laneShareListKey(pin, boundKey), request.id);
      setRequests((current) => (current ?? []).filter((entry) => entry.id !== request.id));
      const who = laneShareRequester(request).name;
      if (approve && wake === "refused") {
        // The cloud said no (credits, the awake limit): the ask stays open to approve again.
        setLine({ text: `${BRAND.CLOUD_NAME} refused the wake (credits or the awake limit). The request stays open.`, tone: "crit" });
        void load();
      } else if (approve) {
        const upgradeRole = laneShareRoleOf(request.wantedPreset);
        const text = request.kind === "wake"
          ? `Waking the computer for ${who}.`
          : request.kind === "upgrade"
            ? `${who} now has ${laneShareRoleLabel(upgradeRole)}.`
            : `${who} is in.`;
        setLine({ text, tone: "ok" });
      } else {
        setLine({ text: `Denied. ${who} can ask again tomorrow.`, tone: null });
      }
    } catch (error) {
      setLine({ text: laneShareProblem(error, { pin: usedTarget }).message, tone: "crit" });
    } finally {
      setBusy(null);
    }
  };

  const isPrimaryFor = (request: LaneShareGiverRequestView, answer: RequestAnswer): boolean => {
    if (primaryRequestIds.has(request.id)) return true;
    if (answer.kind !== "here") return false;
    return storeLaneTypeFor(request.laneId, answer.pins, boundKey, activeLanes, crossMachineLanesByMachineId) === "primary";
  };

  const requestsReady = requests !== null;
  const requestsCount = requests?.length ?? 0;
  const readFailed = readProblem !== null;
  const signedOut = readProblem?.code === "signed_out";
  React.useEffect(() => {
    onSummary?.({ ready: requestsReady, count: requestsCount, failed: readFailed, signedOut });
  }, [onSummary, readFailed, requestsCount, requestsReady, signedOut]);

  const showReadProblem = readProblem !== null && !signedOut;
  if (!requests || (requests.length === 0 && !showReadProblem)) return null;
  return (
    <ModernSection
      group="Sharing"
      anchor="sharing-requests"
      title="Requests"
      hint="Approve or deny access requests."
    >
      <div className="ade-modern-stack" data-testid="sharing-requests">
        {showReadProblem ? (
          <Banner
            layout="inline"
            model={{
              id: "sharing-requests-problem",
              tone: readProblem.blocking ? "warning" : "error",
              title: readProblem.message,
              report: false,
              actions: [{ label: "Try again", onClick: () => { void load(); } }],
            }}
          />
        ) : null}
        {line ? <div className="ade-shr-line-note" data-tone={line.tone ?? undefined} role={line.tone === "crit" ? "alert" : "status"}>{line.text}</div> : null}
        {requests.length > 0 ? (
          <ModernRows>
            {requests.map((request) => {
              const answer = answerOf(request);
              return (
                <RequestItem
                  key={request.id}
                  request={request}
                  answer={answer}
                  isPrimary={isPrimaryFor(request, answer)}
                  laneTypePending={unresolvedLaneTypeIds.has(request.id)}
                  disabled={busy != null}
                  busy={busy === request.id}
                  onDecide={(approve, targets, role) => { void decide(request, approve, targets, role); }}
                />
              );
            })}
          </ModernRows>
        ) : null}
      </div>
    </ModernSection>
  );
}

/** One ask: who, for which lane, and its answer on the right. */
function RequestItem({ request, answer, isPrimary, laneTypePending, disabled, busy, onDecide }: {
  request: LaneShareGiverRequestView;
  answer: RequestAnswer;
  isPrimary: boolean;
  laneTypePending: boolean;
  disabled: boolean;
  busy: boolean;
  onDecide: (approve: boolean, targets: readonly OpenProjectBinding[], role?: LaneShareRole) => void;
}) {
  const person = laneShareRequester(request);
  const wanted = laneShareRoleOf(request.wantedPreset);
  const [role, setRole] = React.useState<LaneShareRole>(wanted === "custom" ? "feedback" : wanted);
  const ask = request.kind === "wake" ? "Wake request"
    : request.kind === "upgrade" ? `Asks for ${laneShareRoleLabel(wanted)}`
      : null;
  const giving = request.kind === "join" ? role : request.kind === "upgrade" ? wanted : null;
  const approveLabel = request.kind === "wake" ? "Wake"
    : request.kind === "upgrade" ? (wanted !== "custom" ? `Give ${laneShareRoleLabel(wanted)}` : "Allow")
      : "Approve";
  const laneLocation = `${request.laneLabel ?? "Lane"}${request.projectLabel ? ` in ${request.projectLabel}` : ""}`;
  return (
    <div className="ade-shr-row ade-shr-req" data-list="requests" data-testid="lane-share-request-row">
      <LaneShareAvatar person={person} size={28} />
      <div className="ade-shr-main">
        <div className="ade-shr-line">
          <span className="ade-shr-title" title={person.handle ?? person.name}>{person.name}</span>
          {person.handle ? <span className="ade-shr-handle" title={person.handle}>{person.handle}</span> : null}
        </div>
        <RequestFacts
          parts={[
            ask ? <span key="ask" className="ade-shr-ask">{ask}</span> : null,
            (
              <span key="lane" className="ade-shr-fact-in">
                <GitBranch size={11} weight="bold" aria-hidden />
                <span className="ade-shr-fact-text"><span title={laneLocation}>{laneLocation}</span></span>
              </span>
            ),
            <span key="ago" className="ade-shr-num">{formatLaneShareAgo(request.createdAt, Date.now())}</span>,
          ]}
        />
        {request.note ? <q className="ade-shr-note" title={request.note}>{request.note}</q> : null}
        {giving === "collaborate" && answer.kind === "here" ? (
          isPrimary ? (
            <LaneSharePrimaryWarning />
          ) : (
            <span className="ade-shr-caution">Collaborate lets them run agent turns and start chats.</span>
          )
        ) : null}
      </div>
      <div className="ade-shr-end ade-shr-req-actions">
        {answer.kind === "here" ? (
          <>
            {request.kind === "join" ? (
              <RolePicker value={role} onChange={(next) => { if (next !== "custom") setRole(next); }} disabled={disabled} compact isPrimary={isPrimary} />
            ) : null}
            <button type="button" className="ade-modern-btn ade-shr-quiet" data-variant="ghost" data-size="sm" disabled={disabled} onClick={() => onDecide(false, answer.pins)}>
              Deny
            </button>
            <button
              type="button"
              className="ade-modern-btn"
              data-tone="primary"
              data-size="sm"
              disabled={disabled || (laneTypePending && giving === "collaborate")}
              onClick={() => onDecide(true, answer.pins, request.kind === "join" ? role : undefined)}
              aria-label={request.kind === "join" ? `Approve ${person.name} as ${laneShareRoleLabel(role)}` : undefined}
            >
              {busy ? "…" : approveLabel}
            </button>
          </>
        ) : (
          <>
            <span className="ade-shr-pill" title={`${answer.text}. Answer it there, or on your phone.`}>
              <span className="kit-dot" aria-hidden />
              <span className="ade-shr-pill-text">{answer.text}</span>
            </span>
            {answer.denyPin ? (
              <button type="button" className="ade-modern-btn ade-shr-quiet" data-variant="ghost" data-size="sm" disabled={disabled} onClick={() => onDecide(false, [answer.denyPin!])}>
                Deny
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
