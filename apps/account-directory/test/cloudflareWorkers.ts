/** Stands in for the runtime's `cloudflare:workers` (`vitest.config.ts`): nothing cuts a test's work off. */
export function waitUntil(_work: Promise<unknown>): void {}
