import os from "node:os";
import { stripAnsi } from "../../../shared/ansiStrip";
import type { LaneSetupStepPhase } from "../../../shared/types";

/**
 * How many steps of one parallel group run at once:
 * - Default: `min(4, max(2, floor(cpus/2)))`.
 * - Background groups on a DAEX Cloud computer: `min(2, max(1, floor(cpus/2)))`
 *   so 2-CPU boxes run one heavy background step at a time and 4-CPU boxes run
 *   at most two, leaving headroom for the brain, `sync_tunnel`, and the agent.
 */
export function laneSetupGroupConcurrency(
  cpuCount: number = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length,
  options: { phase?: LaneSetupStepPhase; isCloud?: boolean } = {},
): number {
  const safeCpus = Number.isFinite(cpuCount) && cpuCount > 0 ? Math.floor(cpuCount) : 1;
  const half = Math.floor(safeCpus / 2);
  if (options.isCloud && options.phase === "background") {
    return Math.min(2, Math.max(1, half));
  }
  return Math.min(4, Math.max(2, half));
}

/**
 * Batch keys for steps in declared order: steps next to each other with the
 * same group and phase share one; every other step gets none. Keyed before the
 * phases are split, so `[A g, B background, C g]` never runs A and C together.
 */
export function assignBatchKeys<T extends { group?: string; phase: string }>(entries: readonly T[]): Array<T & { batchKey?: string }> {
  let next = 0;
  let previous: (T & { batchKey?: string }) | null = null;
  return entries.map((entry) => {
    let batchKey: string | undefined;
    if (entry.group) {
      batchKey = previous && previous.group === entry.group && previous.phase === entry.phase && previous.batchKey
        ? previous.batchKey
        : `batch-${(next += 1)}`;
    }
    const keyed = { ...entry, ...(batchKey ? { batchKey } : {}) };
    previous = keyed;
    return keyed;
  });
}

/** Consecutive entries with the same batch key form one batch; every other entry is a batch of one. */
export function groupBatches<T extends { batchKey?: string }>(entries: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (const entry of entries) {
    const last = batches[batches.length - 1];
    if (entry.batchKey && last && last[0]!.batchKey === entry.batchKey) last.push(entry);
    else batches.push([entry]);
  }
  return batches;
}

const LINE_MAX_CHARS = 200;

/** The last non-empty line of a chunk of output, without colour codes, capped. */
export function lastOutputLine(text: string): string | null {
  const lines = stripAnsi(text).split(/\r?\n|\r/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (line) return line.length > LINE_MAX_CHARS ? `${line.slice(0, LINE_MAX_CHARS - 1)}…` : line;
  }
  return null;
}
