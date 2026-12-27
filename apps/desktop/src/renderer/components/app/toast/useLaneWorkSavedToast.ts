import { useEffect } from "react";
import { DELETED_LANE_KEEP_DAYS } from "../../../../shared/laneCleanup";
import type { LaneDeleteEvent, OpenProjectBinding } from "../../../../shared/types";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useTabCopyPin } from "../../../state/repositoryScope";
import { isLaneDeleteHere } from "./laneDeletesHere";
import { openDeletedLanesAction, restoreSavedLaneAction } from "./savedLaneActions";
import { READABLE_TOAST_DURATION_MS, showToast } from "./toastStore";
import { BRAND } from "../../../../shared/brand";

/**
 * The project a finished delete ran in: the user can switch tabs while it
 * runs, so what follows it must not use the active tab. The event's `origin`
 * names it; the copy the event came from (`subscribedPin`) is the fallback
 * for a delete this window did not start.
 */
export function deleteEventBinding(event: LaneDeleteEvent, subscribedPin: OpenProjectBinding | null): OpenProjectBinding | null {
  return event.origin !== undefined ? event.origin : subscribedPin;
}

/**
 * A delete that kept unsaved work says so once, on the machine it ran on,
 * with a way back: Restore now, or the list in Recently deleted.
 */
export function useLaneWorkSavedToast(): void {
  // Follows the open copy's deletes, as before; its machine is named.
  const tabPin = useTabCopyPin();
  const tabPinKey = tabPin?.key ?? null;
  useEffect(() => {
    const subscribe = window.ade?.lanes?.onDeleteEvent;
    const subscribedPin = tabPin;
    if (!subscribe || !subscribedPin) return;
    const announced = new Set<string>();
    return subscribe((event) => {
      const { savedWork: saved, overallStatus } = event.progress;
      const finished = overallStatus === "completed" || overallStatus === "completed_with_warnings";
      if (!finished || !saved || announced.has(saved.id) || isLaneDeleteHere(event.progress.laneId)) return;
      announced.add(saved.id);
      const binding = deleteEventBinding(event, subscribedPin);
      const toastId = `lane-work-saved:${saved.id}`;
      // DAEX Web has no route to a local pin; its own machine is the default.
      const restorePin = isWebClientMode() && binding?.kind === "local" ? subscribedPin : binding;
      showToast({
        id: toastId,
        tone: "info",
        title: saved.uncommitted ? `Kept ${saved.laneName}'s uncommitted work` : `Kept ${saved.laneName}'s unpushed commits`,
        message: `${BRAND.NAME} keeps it for ${DELETED_LANE_KEEP_DAYS} days.`,
        durationMs: READABLE_TOAST_DURATION_MS,
        replayMask: { title: true, message: true },
        actions: [
          ...(restorePin ? [restoreSavedLaneAction(saved, restorePin, toastId)] : []),
          openDeletedLanesAction(binding),
        ],
      });
    }, subscribedPin);
    // `tabPinKey` carries the pin's identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabPinKey]);
}
