import { createContext, useContext, useMemo } from "react";
import type { LaneSummary, TerminalSessionSummary } from "../../shared/types";
import { useRootAppStore } from "./appStore";
import { NO_LANE_IDS, useUpstreamTaskLaneIds } from "./cloudAccountStore";

/** True around Upstream's own chat page: the one place that lists its lanes. */
export const UpstreamLanesListed = createContext(false);

/** The lanes this surface must not list: the account's Upstream tasks, everywhere but in Upstream. */
function useHiddenUpstreamLaneIds(): ReadonlySet<string> {
  const listed = useContext(UpstreamLanesListed);
  const laneIds = useUpstreamTaskLaneIds();
  return listed ? NO_LANE_IDS : laneIds;
}

/** Whether a lane's chat is Upstream's: on Upstream's page, or in its own window, which only the account's tasks name. */
export function useIsUpstreamChat(laneId: string | null): boolean {
  const listed = useContext(UpstreamLanesListed);
  const laneIds = useUpstreamTaskLaneIds();
  return listed || (laneId != null && laneIds.has(laneId));
}

/** What another machine lists for the project, as each part of the store keeps it. */
type MachineRows = { machineId: string; lanes: LaneSummary[]; sessions?: TerminalSessionSummary[] };

/**
 * Upstream's work stays in the Upstream tab: a project tab of the same
 * repository lists none of its lanes. A computer that has only such lanes is
 * not one of the project's computers either. The same list when nothing is hidden.
 */
function withoutUpstreamLanes<S extends MachineRows>(machines: readonly S[], laneIds: ReadonlySet<string>): readonly S[] {
  if (!laneIds.size) return machines;
  let changed = false;
  const shown = machines.flatMap((machine) => {
    if (!machine.lanes.some((lane) => laneIds.has(lane.id)) && !machine.sessions?.some((session) => laneIds.has(session.laneId))) return [machine];
    changed = true;
    const lanes = machine.lanes.filter((lane) => !laneIds.has(lane.id));
    if (!lanes.some((lane) => lane.laneType !== "primary")) return [];
    const sessions = machine.sessions?.filter((session) => !laneIds.has(session.laneId));
    return [{ ...machine, lanes, ...(sessions ? { sessions } : {}) }];
  });
  return changed ? shown : machines;
}

export function useSlicesWithoutUpstream<S extends MachineRows>(slices: readonly S[]): readonly S[] {
  const laneIds = useHiddenUpstreamLaneIds();
  return useMemo(() => withoutUpstreamLanes(slices, laneIds), [laneIds, slices]);
}

/** {@link useSlicesWithoutUpstream} for a surface that reads the machines by id. */
export function useMachinesWithoutUpstream<S extends MachineRows>(machines: Record<string, S>): Record<string, S> {
  const laneIds = useHiddenUpstreamLaneIds();
  return useMemo(() => {
    const slices = Object.values(machines);
    const shown = withoutUpstreamLanes(slices, laneIds);
    return shown === slices ? machines : Object.fromEntries(shown.map((slice) => [slice.machineId, slice]));
  }, [laneIds, machines]);
}

/** The machines that have lanes of the project, by id: to pick one of them, or to find a lane's own. */
export function useLaneCatalogMachines() {
  return useMachinesWithoutUpstream(useRootAppStore((state) => state.crossMachineLaneCatalogByMachineId));
}

const laneIdOfRow = (row: { laneId?: string | null }) => row.laneId;
const laneIdOfLaunch = (launch: { snapshot: { laneId: string } }) => launch.snapshot.laneId;

function useShownRows<T>(rows: T[], laneIdOf: (row: T) => string | null | undefined): T[] {
  const laneIds = useHiddenUpstreamLaneIds();
  return useMemo(() => {
    const hidden = (row: T) => laneIds.has(laneIdOf(row) ?? "");
    return rows.some(hidden) ? rows.filter((row) => !hidden(row)) : rows;
  }, [laneIdOf, laneIds, rows]);
}

/** The same for rows that each name their lane (the Files tab's workspaces). */
export function useRowsWithoutUpstream<T extends { laneId?: string | null }>(rows: T[]): T[] {
  return useShownRows(rows, laneIdOfRow);
}

/** The same for launches, whose lane no machine lists yet. */
export function useLaunchesWithoutUpstream<T extends { snapshot: { laneId: string } }>(launches: T[]): T[] {
  return useShownRows(launches, laneIdOfLaunch);
}
