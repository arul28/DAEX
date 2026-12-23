import type { BigIntStats } from "node:fs";

/** File times can be this coarse (FAT keeps every second one). */
export const FILE_TIME_GRAIN_MS = 2_000;

/** When a file last changed in any way: what it says, its name, its permissions. */
export const changedAt = (stat: BigIntStats): number => Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs);
