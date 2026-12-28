import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  LaneSummary,
  OpenProjectBinding,
} from "../../../shared/types";
import { useAppStore } from "../../state/appStore";
import { isRemoteConnectStoppedError, isRemoteMachineAwayError } from "../../../shared/runtimeErrors";
import { useLaneDeleteRun } from "../lanes/laneDelete/LaneDeleteDialog";
import type { LaneDeletePick } from "../lanes/laneDelete/laneDeletePlan";
import { useLaneDeleteTargets } from "../lanes/laneDelete/laneDeleteTargets";
import { ManageLaneDialog, type LaneActionError } from "../lanes/ManageLaneDialog";
import { extractError } from "../../lib/format";
import { usePinTargetsTab } from "../../state/crossMachineLanes";
import { useTabCopyPin } from "../../state/repositoryScope";
import { archiveLane } from "../cloudLane/archiveLane";
import { useCloudLaneDelete } from "../cloudLane/deleteCloudLane";
import { cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import { requireChatPin } from "../chat/chatMachinePin";

export type WorkManageLaneDialogHostProps = {
  laneId: string | null;
  lane?: LaneSummary;
  runtimePin?: OpenProjectBinding;
  onClose: () => void;
};

export const WorkManageLaneDialogHost = memo(function WorkManageLaneDialogHost({
  laneId,
  lane: pinnedLane,
  runtimePin: lanePinProp,
  onClose,
}: WorkManageLaneDialogHostProps) {
  // No pin means the lane comes from the store's list, which is the tab's copy,
  // so its calls go to that copy. An offline copy leaves no pin and the calls refuse.
  const tabCopyPin = useTabCopyPin();
  const runtimePin = lanePinProp ?? tabCopyPin ?? undefined;
  const runtimePinKey = runtimePin?.key ?? null;
  const runtimePinRef = useRef(runtimePin);
  runtimePinRef.current = runtimePin;
  const lanes = useAppStore((state) => state.lanes);
  const refreshLanes = useAppStore((state) => state.refreshLanes);
  const [pinnedLanes, setPinnedLanes] = useState<LaneSummary[]>(() => pinnedLane ? [pinnedLane] : []);
  const [pinnedLanesLoaded, setPinnedLanesLoaded] = useState(false);
  // The lane's own list is read only for another machine; the tab's copy uses the store.
  const runsOnTab = usePinTargetsTab(runtimePin);
  const foreignPin = runsOnTab ? undefined : runtimePin;
  const allLanes = foreignPin ? pinnedLanes : lanes;
  const lane = allLanes.find((candidate) => candidate.id === laneId)
    ?? (foreignPin && !pinnedLanesLoaded && pinnedLane?.id === laneId ? pinnedLane : null);
  const [laneActionBusy, setLaneActionBusy] = useState(false);
  const [laneActionStatus, setLaneActionStatus] = useState<string | null>(null);
  const [laneActionError, setLaneActionError] = useState<LaneActionError | null>(null);

  const refreshManagedLanes = useCallback(async (options?: { includeStatus?: boolean }) => {
    if (!foreignPin) {
      await refreshLanes(options);
      return;
    }
    // Nothing to read from a sleeping computer: the dialog keeps the lane it opened with.
    if (cloudMachineKeyAtRest(foreignPin)) return;
    const next = await window.ade.lanes.list(
      { includeStatus: options?.includeStatus ?? true },
      foreignPin,
    );
    setPinnedLanes(next);
    setPinnedLanesLoaded(true);
  }, [refreshLanes, foreignPin]);

  useEffect(() => {
    if (!foreignPin) {
      setPinnedLanes([]);
      setPinnedLanesLoaded(false);
      return;
    }
    setPinnedLanes(pinnedLane ? [pinnedLane] : []);
    setPinnedLanesLoaded(false);
    void refreshManagedLanes({ includeStatus: true }).catch((error) => {
      // A fresh copy of a lane the dialog already shows. An asleep or away
      // machine (a DAEX Cloud computer at rest) is no failure: the dialog keeps
      // the lane it opened with, and its account-level actions (a cloud delete)
      // never needed that machine. A link that waits on the person (sign in,
      // pair again) still shows: waiting will not bring it back.
      if (isRemoteMachineAwayError(error) && !isRemoteConnectStoppedError(error)) return;
      setLaneActionError({ message: extractError(error), kind: "failure" });
    });
  }, [pinnedLane, refreshManagedLanes, foreignPin]);

  useEffect(() => {
    if (laneId && !lane && (!foreignPin || pinnedLanesLoaded)) onClose();
  }, [lane, laneId, onClose, pinnedLanesLoaded, foreignPin]);

  useEffect(() => {
    if (!laneId) {
      setLaneActionBusy(false);
      setLaneActionStatus(null);
      setLaneActionError(null);
    }
  }, [laneId]);

  const runLaneAction = useCallback(async (
    fn: () => Promise<void>,
    status: string,
  ): Promise<boolean> => {
    setLaneActionBusy(true);
    setLaneActionStatus(status);
    setLaneActionError(null);
    try {
      await fn();
      await refreshManagedLanes({ includeStatus: false });
      onClose();
      return true;
    } catch (error) {
      setLaneActionError({ message: extractError(error), kind: "failure" });
      return false;
    } finally {
      setLaneActionBusy(false);
      setLaneActionStatus(null);
    }
  }, [onClose, refreshManagedLanes]);

  const handleArchive = useCallback(async (): Promise<boolean> => {
    if (!lane || lane.laneType === "primary") return false;
    return await runLaneAction(async () => {
      await archiveLane(lane.id, requireChatPin(runtimePinRef.current));
    }, "Archiving lane…");
  }, [lane, runLaneAction, runtimePinKey]);

  const cloud = useCloudLaneDelete();
  const deleteTargets = useLaneDeleteTargets(lane, runtimePin);
  const runDelete = useLaneDeleteRun();
  const handleDelete = useCallback(async (picks: LaneDeletePick[]) => {
    return await runDelete(picks, undefined, { preflight: true, inlineFailures: true });
  }, [runDelete]);

  const cloudLaneIds = useMemo(
    () => (lane && cloud.isCloudLane(runtimePinRef.current, lane.id) ? new Set([lane.id]) : null),
    [cloud, lane, runtimePinKey],
  );

  if (!laneId || !lane) return null;

  // A sleeping DAEX Cloud lane is managed from the account.
  const resting = cloudLaneIds != null && cloudMachineKeyAtRest(runtimePin) != null;

  return (
    <ManageLaneDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      managedLane={lane}
      allLanes={allLanes}
      runtimePin={runtimePin}
      cloudLaneIds={cloudLaneIds}
      deleteTargets={deleteTargets}
      laneActionBusy={laneActionBusy}
      laneActionStatus={laneActionStatus}
      laneActionError={laneActionError}
      onArchive={handleArchive}
      onDelete={handleDelete}
      onAppearanceChanged={() => refreshManagedLanes({ includeStatus: false })}
      resting={resting}
    />
  );
});
