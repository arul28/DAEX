import path from "node:path";
import { pathKey } from "../shared/pathCompare";

/** Per-project exclusive lock shared between `laneFinishService` and `publishCurrentProject`. */
const projectMutationLocks = new Map<string, Promise<unknown>>();

export async function withProjectMutationLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = pathKey(path.resolve(projectRoot));
  const previous = projectMutationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate, () => gate);
  projectMutationLocks.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (projectMutationLocks.get(key) === tail) projectMutationLocks.delete(key);
  }
}
