/**
 * One value for the whole process. A module variable is not that: two bundles
 * in one process each carry their own copy of a module. (A worker thread is
 * still apart, because it has its own `globalThis`.)
 */
export function processWide<T>(name: string, create: () => T): T {
  const scope = globalThis as unknown as Record<symbol, T | undefined>;
  return (scope[Symbol.for(`daex.${name}`)] ??= create());
}
