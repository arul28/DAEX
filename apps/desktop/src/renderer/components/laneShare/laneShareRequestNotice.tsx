import { UserPlus } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { OpenProjectBinding } from "../../../shared/types";
import type { LaneShareGiverRequestView } from "../../../shared/types/laneShare";
import { dismissToast, showToast } from "../app/toast/toastStore";
import { laneShareProblem } from "./laneShareModel";
import { forgetLaneShareRequest, onNewLaneShareRequests, openLaneShareSheet } from "./laneShareStore";
import { requireVisibleRecipient, laneShareRequester, laneShareRoleLabel, laneShareRoleOf } from "./laneShareIdentity";

/**
 * The owner's sticky notice for a new request: someone asks to join a lane,
 * a guest asks for more access, or asks to wake a sleeping cloud computer.
 * It stays until answered or closed (a request waits for a person). Review
 * opens the lane's Share panel; Deny answers from the toast. Approve is in
 * the panel, where the role is picked; a wake has no role, so Wake it
 * answers from the toast (its lane may be on the computer that is asleep).
 */

function askText(request: LaneShareGiverRequestView): string {
  const lane = request.laneLabel?.trim() || "a lane";
  if (request.kind === "wake") return `asks you to wake the computer of ${lane}`;
  if (request.kind === "upgrade") return `asks for ${laneShareRoleLabel(laneShareRoleOf(request.wantedPreset))} on ${lane}`;
  return `asks to join ${lane}`;
}

function showRequestNotice(request: LaneShareGiverRequestView, listKey: string, pin: OpenProjectBinding | null): void {
  const who = laneShareRequester(request);
  const id = `lane-share-request:${request.id}`;
  const answer = (approve: boolean) => {
    if (!pin || (approve && !requireVisibleRecipient(who.name))) return;
    const call = approve
      ? window.ade.laneShare.approveRequest({ requestId: request.id }, pin)
      : window.ade.laneShare.denyRequest({ requestId: request.id }, pin);
    void call.then(
      (result: { wake?: string | null }) => {
        forgetLaneShareRequest(listKey, request.id);
        dismissToast(id);
        // The cloud can still say no (credits, the awake cap): the computer stays asleep, so say so.
        if (approve && result.wake === "refused") {
          showToast({
            tone: "warning",
            title: "The computer didn't wake",
            message: `${BRAND.CLOUD_NAME} refused the wake (credits or the awake limit). Wake it from the ${BRAND.CLOUD_NAME} page.`,
            report: false,
          });
        }
      },
      (error: unknown) => showToast({
        tone: "error",
        title: approve ? "Couldn't wake it" : "Couldn't deny the request",
        message: laneShareProblem(error, { pin }).message,
        report: false,
      }),
    );
  };
  showToast({
    id,
    tone: "info",
    icon: <UserPlus size={16} weight="bold" />,
    title: `${who.name} ${askText(request)}`,
    message: request.note ? `“${request.note}”` : who.handle ?? undefined,
    replayMask: { title: true, message: true },
    durationMs: 0,
    actions: [
      request.kind === "wake"
        // A wake has no role to pick, and its lane is often on the computer that is asleep: answer here.
        ? { label: "Wake it", keepOpen: true, onClick: () => answer(true) }
        : {
            label: "Review",
            onClick: () => openLaneShareSheet({
              listKey,
              laneId: request.laneId,
              laneName: request.laneLabel?.trim() || "this lane",
              pin,
              machineName: pin?.kind === "remote" ? pin.runtimeName : null,
            }),
          },
      { label: "Deny", variant: "secondary", keepOpen: true, onClick: () => answer(false) },
    ],
  });
}

/** Installs the request notice for this window. Returns its removal. */
export function installLaneShareRequestNotices(): () => void {
  return onNewLaneShareRequests((key, pin, fresh) => {
    // Only asks of the last 15 minutes: an old ask seen late is in the panel and Settings, not a toast.
    const since = Date.now() - 15 * 60_000;
    for (const request of fresh) {
      if (request.createdAt >= since) showRequestNotice(request, key, pin);
    }
  });
}
