import { useState } from "react";
import type { CloudLaneWithoutComputer } from "../../../shared/cloudLaneLife";
import { BRAND } from "../../../shared/brand";
import { ADE_CLOUD_NAME } from "../../../shared/adeCloudMachine";
import { Dialog, openDialog } from "../ui/dialog";
import { LaneMoveDialog } from "./LaneMoveDialog";
import { useLaneMoveTargets, type LaneMoveTarget } from "./useLaneMoveTargets";

export const CONTINUE_ON_OWN_COMPUTER_LABEL = "Continue on my own computer";

/**
 * A lane DAEX Cloud keeps without a computer goes on, on one of the person's
 * own: the way on when the plan has no computer or no credits left for it. The
 * lane, its chats and its saved work come back there (`kept_lane_move`). With
 * one computer that can take it, the move's own dialog opens at once.
 */
function ContinueOnOwnComputer({ lane, onClose }: { lane: CloudLaneWithoutComputer; onClose: () => void }) {
  const source = {
    kind: "cloudGone" as const,
    laneId: lane.laneId,
    laneName: lane.laneName,
    pin: null,
    sessionId: null,
    machineKey: lane.formerMachineKey,
    machineName: ADE_CLOUD_NAME,
    cloudInstanceId: null,
  };
  const state = useLaneMoveTargets(source, true);
  const targets = state.status === "ready" ? state.targets : [];
  const ready = targets.filter((target) => target.ready);
  // Kept from the first answer on: a computer that comes online later must not swap the window under the person.
  const [picked, setPicked] = useState<LaneMoveTarget | null>(ready.length === 1 ? ready[0]! : null);
  if (picked) return <LaneMoveDialog source={source} target={picked} changes={null} onClose={onClose} />;
  return (
    <Dialog
      open
      size="sm"
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={`Continue ${lane.laneName} on your own computer`}
      description={ready.length ? "Its chats and saved work move there with it." : `Open this project in ${BRAND.NAME} on one of your computers, then try again.`}
      actions={[
        ...ready.map((target) => ({ label: target.name, variant: "solid" as const, onClick: () => setPicked(target) })),
        { label: "Not now", variant: "secondary" as const, onClick: onClose },
      ]}
    />
  );
}

export function openContinueOnOwnComputer(lane: CloudLaneWithoutComputer): void {
  openDialog((close) => <ContinueOnOwnComputer lane={lane} onClose={close} />, { key: "continue-on-own-computer" });
}
