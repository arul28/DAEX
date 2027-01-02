/**
 * What the person did to this computer's lane while it slept: archived it, or
 * brought it back. Nothing wakes a computer for that (`laneArchive.ts` on the
 * account server), so its brain asks at each wake, before any message goes to a
 * chat, and at each save, and does the same here.
 */

import type { CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { AdeRuntime } from "../../bootstrap";

export async function applyLaneArchiveAsks(args: {
  api: Pick<CloudApiClient, "laneArchiveAsks" | "laneArchiveDone">;
  instanceId: string;
  /** The runtime of every project here; null for one that didn't open. */
  runtimes: () => Promise<Array<{ laneService: Pick<AdeRuntime["laneService"], "list" | "archive" | "unarchive"> } | null>>;
  logger: Logger;
}): Promise<number> {
  const { api, instanceId, logger } = args;
  let applied = 0;
  try {
    const asks = await api.laneArchiveAsks(instanceId);
    if (!asks.length) return 0;
    const runtimes = await args.runtimes();
    for (const ask of asks) {
      let known = runtimes.every((runtime) => runtime != null);
      for (const runtime of runtimes) {
        const lane = (await runtime?.laneService.list({ includeArchived: true, includeStatus: false }))?.find((entry) => entry.id === ask.laneId);
        if (!runtime || !lane) continue;
        known = true;
        if (Boolean(lane.archivedAt) !== ask.archived) await (ask.archived ? runtime.laneService.archive({ laneId: lane.id }) : runtime.laneService.unarchive({ laneId: lane.id }));
        applied += 1;
      }
      // A project that didn't open can hold the lane: asked again at the next wake or save.
      if (known) await api.laneArchiveDone(instanceId, ask);
    }
  } catch (error) {
    logger.warn("cloud.lane_archive_asks_failed", { error: error instanceof Error ? error.message : String(error) });
  }
  return applied;
}
