import { useMemo } from "react";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import type { LaneType, OpenProjectBinding } from "../../../shared/types";
import { stopSharingLaneWithAll } from "./laneShareActions";
import { isLiveLaneShare } from "./laneShareModel";
import { openLaneShareSheet, useLaneShareList } from "./laneShareStore";

/** The share entries a lane menu offers (`buildLaneMenuGroups`' `share`). */
export type LaneMenuShareArgs = {
  /** Live shares (pending and active) of the lane. */
  liveCount: number;
  onShare: () => void;
  onManage: () => void;
  onStopAll: () => void;
};

/**
 * "Share lane…", "Manage sharing…" and "Stop sharing with all" for one lane.
 * `pin` is the lane's machine (null: the tab's). Reads the machine's cached
 * share list; it loads once per machine, not per lane.
 */
export function useLaneShareMenu(args: {
  laneId: string | null;
  laneName: string | null;
  pin: OpenProjectBinding | null | undefined;
  machineName?: string | null;
  /** A lane being made cannot be shared yet. */
  disabled?: boolean;
  /**
   * The lane's type. The main checkout (`primary`) shares like any lane; its
   * Share panel warns when Collaborate would run agents in the repository root.
   */
  laneType?: LaneType | null;
}): LaneMenuShareArgs | null {
  const { key, entry, pin } = useLaneShareList(args.pin, { enabled: !args.disabled && Boolean(args.laneId) });
  const pinKey = pin?.key ?? null;
  const shares = entry?.shares;
  return useMemo(() => {
    if (args.disabled || !args.laneId || !key) return null;
    const laneId = args.laneId;
    const rawName = args.laneName?.trim() ?? "";
    const laneName = rawName
      ? laneDisplayName({ name: rawName, laneType: args.laneType ?? null })
      : args.laneType === "primary"
        ? laneDisplayName({ name: "", laneType: "primary" })
        : "this lane";
    const live = (shares ?? []).filter((share) => share.laneId === laneId && isLiveLaneShare(share));
    const open = (grantId?: string | null) => openLaneShareSheet({
      listKey: key,
      laneId,
      laneName,
      pin,
      machineName: args.machineName ?? (args.pin?.kind === "remote" ? args.pin.runtimeName : null),
      grantId: grantId ?? null,
      ...(args.laneType != null ? { isPrimary: args.laneType === "primary" } : {}),
    });
    return {
      liveCount: live.length,
      onShare: () => open(null),
      onManage: () => open(live[0]?.grantId ?? null),
      onStopAll: () => { void stopSharingLaneWithAll({ laneName, shares: live, pin, listKey: key }); },
    };
    // `pin` is read through its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [args.disabled, args.laneId, args.laneName, args.laneType, args.machineName, key, pinKey, shares]);
}
