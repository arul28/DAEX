import { memo, useCallback, useMemo, useRef, useState } from "react";
import { captureError } from "../../../../shared/sentry/capture";
import { usePrRuntimePin } from "../state/prMachines";

import type { LaneSummary } from "../../../../shared/types";
import { useLaneDeleteRun } from "../../lanes/laneDelete/LaneDeleteDialog";
import type { LaneDeletePick } from "../../lanes/laneDelete/laneDeletePlan";
import { useLaneDeleteTargets } from "../../lanes/laneDelete/laneDeleteTargets";
import { ManageLaneDialog, type LaneActionError } from "../../lanes/ManageLaneDialog";
import { extractError } from "../../../lib/format";
import { useAppStore } from "../../../state/appStore";
import { requestCrossMachineLanesForMachine, unionSlotIdForBinding, useLanesForPin } from "../../../state/crossMachineLanes";
import { archiveLane } from "../../cloudLane/archiveLane";
import { useCloudLaneDelete } from "../../cloudLane/deleteCloudLane";
import { requirePin } from "../../../state/repositoryScope";

export type PrManageLaneDialogHostProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lane: LaneSummary | null;
};

const EMPTY_PR_MANAGE_LANES: LaneSummary[] = [];

export const PrManageLaneDialogHost = memo(function PrManageLaneDialogHost({
  open,
  onOpenChange,
  lane,
}: PrManageLaneDialogHostProps) {
  const lanes = useAppStore((state) => state.lanes ?? EMPTY_PR_MANAGE_LANES);
  const refreshLanes = useAppStore((state) => state.refreshLanes);
  // The lane lives where the PR's runtime pin says; archive/delete run there.
  const runtimePin = usePrRuntimePin();
  const runtimePinKey = runtimePin?.key ?? null;
  const runtimePinRef = useRef(runtimePin);
  runtimePinRef.current = runtimePin;
  // A pinned lane is resolved (parent, stack, children) against its own
  // machine's lanes only; the tab machine may hold a same-id lane.
  const ownerLanes = useLanesForPin(runtimePin);
  const dialogLanes = ownerLanes ?? lanes;
  const refreshOwnerLanes = useCallback(() => {
    const currentPin = runtimePinRef.current;
    if (currentPin) requestCrossMachineLanesForMachine(unionSlotIdForBinding(currentPin));
    else void refreshLanes({ includeStatus: false }).catch((error: unknown) => {
      captureError(error, { fingerprint: ["pr", "refresh-owner-lanes"] });
    });
  }, [refreshLanes, runtimePinKey]);

  const [laneActionBusy, setLaneActionBusy] = useState(false);
  const [laneActionStatus, setLaneActionStatus] = useState<string | null>(null);
  const [laneActionError, setLaneActionError] = useState<LaneActionError | null>(null);

  const runLaneAction = useCallback(async (
    fn: () => Promise<void>,
    status: string,
  ): Promise<boolean> => {
    setLaneActionBusy(true);
    setLaneActionStatus(status);
    setLaneActionError(null);
    try {
      await fn();
      // Another machine's lane list lives in the union, not this tab's store.
      const currentPin = runtimePinRef.current;
      if (currentPin) requestCrossMachineLanesForMachine(unionSlotIdForBinding(currentPin));
      else await refreshLanes({ includeStatus: false });
      onOpenChange(false);
      return true;
    } catch (err) {
      setLaneActionError({ message: extractError(err), kind: "failure" });
      return false;
    } finally {
      setLaneActionBusy(false);
      setLaneActionStatus(null);
    }
  }, [onOpenChange, refreshLanes, runtimePinKey]);

  const handleArchive = useCallback(async () => {
    if (!lane || lane.laneType === "primary") return false;
    return await runLaneAction(async () => {
      await archiveLane(lane.id, requirePin(runtimePinRef.current));
    }, "Archiving lane…");
  }, [lane, runLaneAction, runtimePinKey]);

  const cloud = useCloudLaneDelete();
  const deleteTargets = useLaneDeleteTargets(lane, runtimePin);
  const runDelete = useLaneDeleteRun();
  const handleDelete = useCallback((picks: LaneDeletePick[]) => {
    onOpenChange(false);
    void runDelete(picks, undefined, { preflight: true });
  }, [onOpenChange, runDelete]);

  const cloudLaneIds = useMemo(
    () => (lane && cloud.isCloudLane(runtimePinRef.current, lane.id) ? new Set([lane.id]) : null),
    [cloud, lane, runtimePinKey],
  );

  if (!open || !lane) return null;

  return (
    <ManageLaneDialog
      open={open}
      onOpenChange={onOpenChange}
      managedLane={lane}
      allLanes={dialogLanes}
      runtimePin={runtimePin}
      cloudLaneIds={cloudLaneIds}
      deleteTargets={deleteTargets}
      laneActionBusy={laneActionBusy}
      laneActionStatus={laneActionStatus}
      laneActionError={laneActionError}
      onArchive={handleArchive}
      onDelete={handleDelete}
      onAppearanceChanged={refreshOwnerLanes}
    />
  );
});

export default PrManageLaneDialogHost;
