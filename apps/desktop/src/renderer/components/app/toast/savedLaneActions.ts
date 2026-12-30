import { stripElectronErrorWrapper } from "../../../../shared/codedError";
import { machineIdForBinding } from "../../../../shared/machineIdentity";
import type { DeletedLaneSnapshot, OpenProjectBinding } from "../../../../shared/types";
import { extractError } from "../../../lib/format";
import { navigateToAppTarget } from "../../../lib/openExternal";
import { restoreDeletedLane } from "./restoreDeletedLane";
import { showToast, type ToastCardAction } from "./toastStore";

/** Opens the deleted lanes in Settings, on the computer that `binding` names. */
export function openDeletedLanesAction(binding: OpenProjectBinding | null): ToastCardAction {
  return {
    label: "Deleted lanes",
    onClick: () => navigateToAppTarget({
      kind: "settings",
      entryId: "storage.recentlyDeleted",
      ...(binding?.kind === "remote" ? { machineId: machineIdForBinding(binding) } : {}),
    }),
  };
}

/** "Restore lane" on the toast of a finished delete: the toast turns into the restore's progress and result. */
export function restoreSavedLaneAction(saved: DeletedLaneSnapshot, pin: OpenProjectBinding, toastId: string): ToastCardAction {
  const replayMask = { title: true, message: true };
  return {
    label: "Restore lane",
    // Stays open: Restore replaces this toast with its progress.
    keepOpen: true,
    onClick: () => {
      showToast({ id: toastId, tone: "info", title: `Restoring ${saved.laneName}…`, durationMs: 0, replayMask });
      // No chat list here: the machine reopens the lane's chats itself.
      void restoreDeletedLane(saved, pin)
        .then((toast) => showToast({ id: toastId, ...toast }))
        .catch((reason: unknown) => {
          showToast({
            id: toastId,
            tone: "error",
            title: `Couldn't restore ${saved.laneName}`,
            message: stripElectronErrorWrapper(extractError(reason)),
            replayMask,
            actions: [openDeletedLanesAction(pin)],
          });
        });
    },
  };
}
