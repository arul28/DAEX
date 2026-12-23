import { createContext, useContext, useMemo } from "react";
import type { LaneSummary, TerminalSessionSummary } from "../../shared/types";
import { NO_LANE_IDS, useUpstreamTaskLaneIds } from "./cloudAccountStore";

/** True around Upstream's own chat page: the one place that lists its lanes. */
export const UpstreamLanesListed = createContext(false);

/** The lanes this surface must not list: the account's Upstream tasks, everywhere but in Upstream. */
function useHiddenUpstreamLaneIds(): ReadonlySet<string> {
  const listed = useContext(UpstreamLanesListed);
  const laneIds = useUpstreamTaskLaneIds();
  return listed ? NO_LANE_IDS : laneIds;
}

/** What another machine lists for the project, as each part of the store keeps it. */
type MachineRows = { machineId: string; lanes: LaneSummary[]; sessions?: TerminalSessionSummary[] };

/**
 * Upstream's work stays in the Upstream tab: a project tab of the same
 * repository lists none of its lanes. A computer that has only such lanes is
 * not one of the project's computers either. The same list when nothing is hidden.
 */
export function withoutUpstreamLanes<S extends MachineRows>(machines: readonly S[], laneIds: ReadonlySet<string>): readonly S[] {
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

/** The same for rows that each name their lane (the Files tab's workspaces). */
export function useRowsWithoutUpstream<T extends { laneId?: string | null }>(rows: T[]): T[] {
  const laneIds = useHiddenUpstreamLaneIds();
  return useMemo(() => {
    const hidden = (row: T) => row.laneId != null && laneIds.has(row.laneId);
    return rows.some(hidden) ? rows.filter((row) => !hidden(row)) : rows;
  }, [laneIds, rows]);
}
