/**
 * Loaded before every test file (`vitest.config.ts`): a test may only reach
 * servers on its own machine. Most files answer the few addresses they know and
 * pass the rest to the real `fetch`, so a slow outside server failed tests that
 * had nothing to do with it.
 */
const real = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  if (hostname !== "127.0.0.1" && hostname !== "localhost") throw new TypeError(`fetch failed: tests have no outside network (${hostname})`);
  return real(input, init);
};
