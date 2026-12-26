import v8 from "node:v8";
import { isAdeCloudComputer } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";

/**
 * How much garbage the brain's heap may gather between full collections, on a
 * DAEX Cloud computer.
 *
 * V8 starts the next full collection when the heap has grown by a factor it
 * picks from the heap *limit*: up to 4 for a limit of 2 GB or more. The brain
 * runs with the build cap its children need (`NODE_OPTIONS`, 58% of the
 * memory, `ade-entrypoint.sh`), so it got the largest factor: a brain on an
 * 8 GB computer held 375 MB of heap pages with about 120 MB in use.
 *
 * A fixed 50% growth is what V8 itself uses near a 768 MB limit. Setting the
 * growth rather than the limit keeps two things as they were: the brain can
 * still use the whole limit when it needs it, so this can never end a busy
 * brain, and `NODE_OPTIONS` is not touched, so builds, terminals and agents
 * inherit the same cap. In a Node bench of streamed chat events over a 110 MB
 * heap: 294 MB resident instead of 354-371 (peak 306 instead of 411-436), for
 * about 1% more time in collections.
 *
 * V8 reads the flag at each collection, so it works from here on.
 * `ADE_BRAIN_HEAP_GROWTH=0` keeps V8's own factor, for a comparison run.
 */

const BRAIN_HEAP_GROWING_PERCENT = 50;
const HEAP_GROWTH_ENV = "ADE_BRAIN_HEAP_GROWTH";

export function limitCloudBrainHeapGrowth(env: NodeJS.ProcessEnv = process.env): void {
  if (!isAdeCloudComputer(env) || env[HEAP_GROWTH_ENV]?.trim() === "0") return;
  try {
    v8.setFlagsFromString(`--heap-growing-percent=${BRAIN_HEAP_GROWING_PERCENT}`);
  } catch {
    // Memory only: the brain keeps V8's own factor.
  }
}
