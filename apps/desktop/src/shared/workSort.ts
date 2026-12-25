import { compareTextNatural } from "./formatting";

export type WorkLaneSortMode = "activity" | "name" | "created" | "manual";

export const WORK_LANE_SORT_MODES: readonly WorkLaneSortMode[] = [
  "activity",
  "name",
  "created",
  "manual",
];

export function normalizeWorkLaneSortMode(value: unknown): WorkLaneSortMode {
  return WORK_LANE_SORT_MODES.includes(value as WorkLaneSortMode)
    ? value as WorkLaneSortMode
    : "created";
}

/** Descending numeric compare that always sorts null and non-finite values last. */
export function compareDescNullsLast(a: number | null, b: number | null): number {
  const left = a !== null && Number.isFinite(a) ? a : null;
  const right = b !== null && Number.isFinite(b) ? b : null;
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return right - left;
}

type WorkSortComparable = {
  id?: string;
  name: string;
  createdMs: number | null;
  latestMs: number | null;
};

/**
 * Mode-dependent comparator shared by lanes, Workstream Groups, and lane
 * clusters inside a group. When `manualIndex` is omitted (surfaces without
 * manual ordering), `"manual"` falls back to `"created"` desc.
 */
export function compareBySortMode(
  a: WorkSortComparable,
  b: WorkSortComparable,
  mode: WorkLaneSortMode,
  manualIndex?: ReadonlyMap<string, number>,
): number {
  switch (mode) {
    case "name":
      return compareTextNatural(a.name, b.name);
    case "activity":
      return compareDescNullsLast(a.latestMs, b.latestMs);
    case "manual":
      if (manualIndex) {
        const ai = a.id !== undefined ? (manualIndex.get(a.id) ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
        const bi = b.id !== undefined ? (manualIndex.get(b.id) ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
        return ai === bi ? 0 : ai - bi;
      }
      return compareDescNullsLast(a.createdMs, b.createdMs);
    case "created":
    default:
      return compareDescNullsLast(a.createdMs, b.createdMs);
  }
}
