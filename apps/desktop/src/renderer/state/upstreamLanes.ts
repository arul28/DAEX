import { createContext, useContext, useMemo } from "react";
import type { LaneSummary, TerminalSessionSummary } from "../../shared/types";
import { useRootAppStore } from "./appStore";
import { NO_LANE_IDS, useUpstreamTaskLaneIds } from "./cloudAccountStore";
import { useVerifyLaneIds } from "./verifyLanes";

/** True around Upstream's own chat page: the one place that lists its lanes. */
export const UpstreamLanesListed = createContext(false);

/** True around Verify's own chat page: the one place that shows a review's lane. */
export const VerifyLanesListed = createContext(false);

/** The lanes this surface must not list. Null `verify`: this is Verify's own page. */
type HiddenLanes = { upstream: ReadonlySet<string>; verify: ReadonlySet<string> | null };

/** The account's Upstream tasks, everywhere but in Upstream, and its Verify reviews, everywhere but in Verify. */
function useHiddenLanes(): HiddenLanes {
  const upstreamListed = useContext(UpstreamLanesListed);
  const verifyListed = useContext(VerifyLanesListed);
  const upstreamIds = useUpstreamTaskLaneIds();
  const verifyIds = useVerifyLaneIds();
  const upstream = upstreamListed ? NO_LANE_IDS : upstreamIds;
  const verify = verifyListed ? null : verifyIds;
  return useMemo(() => ({ upstream, verify }), [upstream, verify]);
}

const isVerifyLane = (lane: LaneSummary, ids: ReadonlySet<string>): boolean => lane.createdBy?.kind === "verify" || ids.has(lane.id);

/** Whether a lane's chat is Upstream's: on Upstream's page, or in its own window, which only the account's tasks name. */
export function useIsUpstreamChat(laneId: string | null): boolean {
  const listed = useContext(UpstreamLanesListed);
  const laneIds = useUpstreamTaskLaneIds();
  return listed || (laneId != null && laneIds.has(laneId));
}

/** What another machine lists for the project, as each part of the store keeps it. */
type MachineRows = { machineId: string; lanes: LaneSummary[]; sessions?: TerminalSessionSummary[] };

/**
 * Upstream's work stays in the Upstream tab, and a Verify review in the Verify
 * tab: a project tab of the same repository lists none of their lanes. A
 * computer that has only Upstream lanes is not one of the project's computers
 * either; one that reviews pull requests is. The same list when nothing is hidden.
 */
function withoutHiddenLanes<S extends MachineRows>(machines: readonly S[], { upstream, verify }: HiddenLanes): readonly S[] {
  let changed = false;
  const shown = machines.flatMap((machine) => {
    const ofUpstream = upstream.size > 0
      && (machine.lanes.some((lane) => upstream.has(lane.id)) || machine.sessions?.some((session) => upstream.has(session.laneId)));
    const ofVerify = new Set(verify ? machine.lanes.filter((lane) => isVerifyLane(lane, verify)).map((lane) => lane.id) : []);
    const isVerifySession = (session: TerminalSessionSummary) => verify != null && (Boolean(session.verifyRunId) || ofVerify.has(session.laneId) || verify.has(session.laneId));
    if (!ofUpstream && !ofVerify.size && !machine.sessions?.some(isVerifySession)) return [machine];
    changed = true;
    const lanes = machine.lanes.filter((lane) => !upstream.has(lane.id) && !ofVerify.has(lane.id));
    if (ofUpstream && !lanes.some((lane) => lane.laneType !== "primary")) return [];
    const sessions = machine.sessions?.filter((session) => !upstream.has(session.laneId) && !isVerifySession(session));
    return [{ ...machine, lanes, ...(sessions ? { sessions } : {}) }];
  });
  return changed ? shown : machines;
}

export function useSlicesWithoutUpstream<S extends MachineRows>(slices: readonly S[]): readonly S[] {
  const hidden = useHiddenLanes();
  return useMemo(() => withoutHiddenLanes(slices, hidden), [hidden, slices]);
}

/** {@link useSlicesWithoutUpstream} for a surface that reads the machines by id. */
export function useMachinesWithoutUpstream<S extends MachineRows>(machines: Record<string, S>): Record<string, S> {
  const hidden = useHiddenLanes();
  return useMemo(() => {
    const slices = Object.values(machines);
    const shown = withoutHiddenLanes(slices, hidden);
    return shown === slices ? machines : Object.fromEntries(shown.map((slice) => [slice.machineId, slice]));
  }, [hidden, machines]);
}

/** The machines that have lanes of the project, by id: to pick one of them, or to find a lane's own. */
export function useLaneCatalogMachines() {
  return useMachinesWithoutUpstream(useRootAppStore((state) => state.crossMachineLaneCatalogByMachineId));
}

const laneIdOfRow = (row: { laneId?: string | null }) => row.laneId;
const laneIdOfLaunch = (launch: { snapshot: { laneId: string } }) => launch.snapshot.laneId;

function useShownRows<T>(rows: T[], laneIdOf: (row: T) => string | null | undefined): T[] {
  const { upstream, verify } = useHiddenLanes();
  return useMemo(() => {
    const hidden = (row: T) => {
      const laneId = laneIdOf(row) ?? "";
      return upstream.has(laneId) || (verify?.has(laneId) ?? false);
    };
    return rows.some(hidden) ? rows.filter((row) => !hidden(row)) : rows;
  }, [laneIdOf, rows, upstream, verify]);
}

/** The same for rows that each name their lane (the Files tab's workspaces). */
export function useRowsWithoutUpstream<T extends { laneId?: string | null }>(rows: T[]): T[] {
  return useShownRows(rows, laneIdOfRow);
}

/** The same for launches, whose lane no machine lists yet. */
export function useLaunchesWithoutUpstream<T extends { snapshot: { laneId: string } }>(launches: T[]): T[] {
  return useShownRows(launches, laneIdOfLaunch);
}
