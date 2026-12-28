import { useCallback, useSyncExternalStore } from "react";
import { Archive, Package, SignIn, SunHorizon, Trash } from "@phosphor-icons/react";
import type { CloudComputerRestart } from "../../../shared/cloudComputerChange";
import { CLOUD_COMPUTER_SIGN_IN_LABEL, CLOUD_MAC_NAME } from "../../../shared/cloudMac";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import type { OpenProjectBinding } from "../../../shared/types";
import { useCloudMachineWakeInFlight } from "../../lib/cloudMachineWake";
import { adeCloudLaneMachineKey, wakeAdeCloudLane } from "../../state/adeCloudLaneWake";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { rootAppStoreApi } from "../../state/appStore";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { subscribeCloudConnectionTargets, subscribeSavedChatLocations } from "../../state/cloudSavedChats";
import { cloudComputerGone, cloudMachineKeyAtRest, subscribeCloudConnectionOnline } from "../../state/cloudSavedChatsSync";
import { requestCrossMachineLanesForMachine } from "../../state/crossMachineLanes";
import type { LaneMenuAction } from "../lanes/laneContextMenuItems";
import { ipcErrorMessage } from "../../lib/format";
import { showToast } from "../app/toast/toastStore";
import { refreshCloudMachines } from "../remoteTargets/useCloudMachines";
import { archiveLane } from "./archiveLane";
import { cloudLaneComputerOfLane, cloudLaneLifeAvailable } from "./cloudLaneActions";
import { useCloudLanePendingPower } from "./cloudLanePendingPower";
import { signInCloudComputerAgain } from "./cloudSignInAgain";
import { cloudLanePower, type CloudLanePower } from "./cloudLaneStatus";
import { useCloudLanesWithoutComputer } from "./cloudLaneStores";
import {
  CLOUD_LANE_WITHOUT_COMPUTER_DELETE_LABEL,
  canDeleteCloudLaneWithoutComputer,
  cloudLaneWithoutComputerRowNow,
  deleteCloudLaneWithoutComputer,
} from "./cloudLanesWithoutComputer";
import { deleteCloudLaneWithCheck, freeCloudLaneWithConfirm } from "./deleteCloudLane";

/** What a menu offers for the DAEX Cloud computer of a lane. */
export type CloudLaneMenu = {
  /** Its computer is not connected here ("asleep") or was deleted ("gone"); null while it is awake. */
  rest: "asleep" | "gone" | null;
  /** The computer's state in a menu's heading: "Computer is asleep". */
  label: string;
  /** Whether Manage lane works now: an asleep lane's size, free and delete are the account's. */
  canManage: boolean;
  /** Wakes (or starts) the computer, or signs in one that lost its sign-in; null when it is not resting, or already on its way. */
  wake: LaneMenuAction | null;
  /** Free computer, Archive lane (one at rest: an awake one has the menu's own) and Delete lane, as the account lets this window do them. */
  life: LaneMenuAction[];
};

function restLabel(power: CloudLanePower, mac: boolean, restart: CloudComputerRestart | undefined): string {
  const noun = mac ? "Mac" : "Computer";
  switch (power) {
    case "asleep":
      return mac ? "Mac is stopped" : "Computer is asleep";
    case "waking":
      if (restart) return `${noun} is ${restart === "size_change" ? "restarting" : "updating"}`;
      return mac ? "Mac is starting" : "Computer is waking";
    case "stopping":
      return mac ? "Mac is stopping" : "Computer is going to sleep";
    default:
      return `${noun} isn't connected`;
  }
}

/**
 * The DAEX Cloud part of every lane and chat menu, one rule for all of them
 * (Work's lane headers and rows, the Lanes list). Everything here is account
 * level, by the computer's id, so it works the same asleep and awake. Null
 * for a lane that is not on DAEX Cloud.
 */
export function useCloudLaneMenu({ laneId, laneName, pin, chatId = null, onClose }: {
  laneId: string | null;
  laneName: string | null;
  pin: OpenProjectBinding | null | undefined;
  /** The active chat/CLI session this menu belongs to, when known (for runner Start proofs). */
  chatId?: string | null;
  onClose: () => void;
}): CloudLaneMenu | null {
  const { computers } = useAdeCloudLaneComputers();
  const subscribeAtRest = useCallback((listener: () => void) => {
    const stopStore = rootAppStoreApi.subscribe(listener);
    const stopTargets = subscribeCloudConnectionTargets(listener);
    const stopOnline = subscribeCloudConnectionOnline(listener);
    const stopLocations = subscribeSavedChatLocations(listener);
    return () => {
      stopStore();
      stopTargets();
      stopOnline();
      stopLocations();
    };
  }, []);
  const atRest = useSyncExternalStore(
    subscribeAtRest,
    () => cloudMachineKeyAtRest(pin) != null,
    () => false,
  );
  const gone = useSyncExternalStore(
    subscribeAtRest,
    () => cloudComputerGone(pin),
    () => false,
  );
  const { lanes: keptLanes, known: keptKnown } = useCloudLanesWithoutComputer(gone);
  const found = laneId && !gone ? cloudLaneComputerOfLane(pin, laneId, computers) : null;
  const computer = found ? computers.find((entry) => entry.instanceId === found.instanceId) ?? null : null;
  const pendingPower = useCloudLanePendingPower(computer?.instanceId);
  const waking = useCloudMachineWakeInFlight(atRest ? adeCloudLaneMachineKey(pin) : null);
  const name = laneName?.trim() || computer?.laneName || "this lane";
  const action = (key: string, label: string, icon: LaneMenuAction["icon"], run: () => void, danger = false): LaneMenuAction => ({
    kind: "action",
    key,
    label,
    icon,
    ...(danger ? { danger: true } : {}),
    onSelect: () => { onClose(); run(); },
  });

  const archive = action("cloud-archive", "Archive lane", Archive, () => {
    if (!laneId || !pin) return;
    void archiveLane(laneId, pin).then(
      () => showToast({ tone: "success", title: `Archived ${name}`, message: "Bring it back from Settings › Deleted & Archived.", replayMask: { title: true } }),
      (error: unknown) => showToast({ tone: "error", title: `Couldn't archive ${name}`, message: ipcErrorMessage(error) || "Try again in a moment.", replayMask: { title: true } }),
    );
  });

  if (gone) {
    const kept = keptLanes.find((entry) => entry.laneId === laneId) ?? null;
    const ready = !cloudLaneLifeAvailable() || keptKnown;
    return {
      rest: "gone",
      label: "Computer deleted",
      canManage: false,
      wake: null,
      life: laneId && ready && canDeleteCloudLaneWithoutComputer({ kept })
        ? [...(kept ? [archive] : []), action("cloud-delete", CLOUD_LANE_WITHOUT_COMPUTER_DELETE_LABEL, Trash, () => {
          void deleteCloudLaneWithoutComputer(cloudLaneWithoutComputerRowNow(laneId, kept, name));
        }, true)]
        : [],
    };
  }
  if (!computer && !atRest) return null;

  const mac = computer?.os === "mac";
  const macPhase = computer?.macPhase ?? null;
  const power = pendingPower ?? cloudLanePower({
    state: computer?.state ?? "asleep",
    waking,
    resting: atRest,
    online: !atRest,
    macPhase,
    unavailable: computer?.unavailable === true,
  });
  const startable = power === "asleep" || (mac && macPhase === "start_failed" && power === "trouble" && computer?.unavailable !== true);
  const signedOut = computer?.signedOut === true;
  const life: LaneMenuAction[] = [];
  if (computer && cloudLaneLifeAvailable()) {
    const { instanceId } = computer;
    // A Mac whose drive is lost has nothing to push from: the server refuses to free it.
    if (macPhase !== "drive_lost") {
      life.push(action("cloud-free", mac ? "Delete the Mac, keep lane" : "Free computer", Package, () => {
        void freeCloudLaneWithConfirm({
          instanceId,
          laneName: name,
          onDone: refreshCloudMachines,
          mac: mac ? { stopped: macPhase === "stopped" || macPhase === "start_failed" } : null,
        });
      }, mac));
    }
    if (atRest) life.push(archive);
    life.push(action("cloud-delete", "Delete lane", Trash, () => {
      void deleteCloudLaneWithCheck({
        instanceId,
        laneName: name,
        askFirst: true,
        onDeleted: () => { if (pin) requestCrossMachineLanesForMachine(machineIdForBinding(pin)); },
      });
    }, true));
  }
  return {
    rest: atRest ? "asleep" : null,
    label: signedOut && power === "asleep" ? `${mac ? "Mac" : "Computer"} is signed out` : restLabel(power, mac, computer?.restart),
    canManage: computer != null,
    wake: atRest && startable && computer && signedOut
      ? action("cloud-sign-in", CLOUD_COMPUTER_SIGN_IN_LABEL, SignIn, () => {
        void signInCloudComputerAgain(computer.instanceId, `${name}'s ${mac ? "Mac" : "computer"}`);
      })
      : atRest && startable
      ? action("cloud-wake", mac ? `Start ${CLOUD_MAC_NAME}` : "Wake computer", SunHorizon, () => {
        // The person's own Wake: Pricing v3 counts it as use. A failed wake says why in its own toast.
        void noteCloudPersonStart(computer?.instanceId, chatId).then(() => { wakeAdeCloudLane(pin); });
      })
      : null,
    life,
  };
}
