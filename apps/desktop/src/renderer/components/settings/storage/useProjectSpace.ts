import { useEffect, useMemo, useRef, useState } from "react";
import type { RepositoryCopy } from "../../../../shared/repositoryTab";
import type { StorageCopySize } from "../../../../shared/types/storage";
import { ipcErrorMessage } from "../../../lib/format";
import { readCopySize, useProjectEntries, type ProjectEntry, type ProjectListState } from "../projects/projectEntries";

export type ProjectSpaceState =
  | { kind: "waiting" }
  | { kind: "ready"; size: StorageCopySize }
  /** That computer's DAEX is too old to measure a copy. */
  | { kind: "outdated" }
  | { kind: "failed"; message: string };

export type ProjectSpace = { key: string; entry: ProjectEntry; copy: RepositoryCopy; state: ProjectSpaceState };

const WAITING: ProjectSpaceState = { kind: "waiting" };

/**
 * The size of every project folder on one computer. Read only while `active`
 * (the person asked for it), one folder at a time: each read walks a whole
 * checkout, and several at once make a busy disk slow for everything else.
 */
export function useProjectSpace(machineId: string, isThisMachine: boolean, active: boolean): {
  listState: ProjectListState;
  projects: ProjectSpace[] | null;
  /** How many still wait for their size. */
  waiting: number;
  refresh: () => void;
} {
  const { state: listState, entries } = useProjectEntries();
  const [sizes, setSizes] = useState<ReadonlyMap<string, ProjectSpaceState>>(new Map());
  const [attempt, setAttempt] = useState(0);
  const copies = useMemo(() => entries?.flatMap((entry) => entry.copies
    .filter((copy) => (isThisMachine ? copy.isThisMachine : copy.machineId === machineId) && copy.online && copy.address && !copy.isAdeCloud)
    .map((copy) => ({ key: `${copy.machineId}\n${copy.rootPath}`, entry, copy }))) ?? null, [entries, isThisMachine, machineId]);
  const copiesRef = useRef(copies);
  copiesRef.current = copies;
  // The list is rebuilt whenever a computer reports in; only another set of folders is a new read.
  const copiesKey = copies?.map((entry) => entry.key).join("\n\n") ?? null;

  useEffect(() => {
    if (!active || copiesKey === null) return undefined;
    let cancelled = false;
    setSizes(new Map());
    void (async () => {
      for (const { key, copy } of copiesRef.current ?? []) {
        if (cancelled) return;
        const state: ProjectSpaceState = await readCopySize(copy).then(
          (size) => (size ? { kind: "ready", size } : { kind: "outdated" }),
          (error: unknown) => ({ kind: "failed", message: ipcErrorMessage(error) || "No answer." }),
        );
        if (!cancelled) setSizes((current) => new Map(current).set(key, state));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, attempt, copiesKey]);

  const projects = useMemo(() => {
    const bytes = (state: ProjectSpaceState) => (state.kind === "ready" ? state.size.repoBytes + state.size.adeBytes : -1);
    return copies
      ?.map((entry) => ({ ...entry, state: sizes.get(entry.key) ?? WAITING }))
      .sort((left, right) => bytes(right.state) - bytes(left.state)) ?? null;
  }, [copies, sizes]);
  return {
    listState,
    projects,
    waiting: projects?.filter((project) => project.state.kind === "waiting").length ?? 0,
    refresh: () => setAttempt((count) => count + 1),
  };
}
