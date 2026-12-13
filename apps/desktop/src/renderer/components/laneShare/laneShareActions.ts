import type { OpenProjectBinding } from "../../../shared/types";
import type { LaneShareGivenEntry } from "../../../shared/types/laneShare";
import { dismissToast, showToast } from "../app/toast/toastStore";
import { confirmDialog } from "../ui/dialog";
import { laneShareGuestLabel, laneShareProblem } from "./laneShareModel";
import { markLaneShareRemoving, markLaneShareRevokePending, reloadLaneShares } from "./laneShareStore";
import { requirePin } from "../../lib/requirePin";

/** The one toast for revokes that failed (each line names the guest and why). */
function showRevokeFailures(failed: readonly string[], total: number): void {
  showToast({
    tone: "error",
    title: failed.length === total ? "Couldn't stop sharing" : "Some shares did not stop",
    message: failed.join("\n"),
    report: false,
  });
}

/**
 * Stops shares on the lane's machine (`pin`), one revoke each. The host
 * closes the guest at once, then tells the directory; a failed directory
 * call leaves the share "removed here", with Retry (revoke again).
 * Returns how many the directory recorded.
 */
export async function revokeLaneShares(
  entries: readonly Pick<LaneShareGivenEntry, "grantId" | "receiverEmail" | "receiverLabel">[],
  pin: OpenProjectBinding | null,
  listKey: string | null,
): Promise<{ revoked: number; pendingDirectory: number; failed: string[] }> {
  let revoked = 0;
  let pendingDirectory = 0;
  let runningTurns = 0;
  const failed: string[] = [];
  for (const entry of entries) {
    try {
      const result = await window.ade.laneShare.revoke({ grantId: entry.grantId }, requirePin(pin, "No computer with this lane is online."));
      runningTurns += result.runningTurnSessionIds?.length ?? 0;
      if (result.directoryRevoked) {
        revoked += 1;
        markLaneShareRevokePending(entry.grantId, false);
      } else {
        pendingDirectory += 1;
        markLaneShareRevokePending(entry.grantId, true);
      }
    } catch (error) {
      failed.push(`${laneShareGuestLabel(entry, "A guest")}: ${laneShareProblem(error, { pin }).message}`);
    }
  }
  await reloadLaneShares(listKey, pin);
  if (failed.length > 0) {
    showRevokeFailures(failed, entries.length);
  } else if (pendingDirectory > 0) {
    showToast({
      tone: "warning",
      title: "Removed on this computer",
      message: "The guest is disconnected here. The account directory did not answer; use Retry on the share to finish.",
    });
  } else if (revoked > 0) {
    showToast({ tone: "success", title: revoked === 1 ? "Share stopped" : `${revoked} shares stopped` });
  }
  if (runningTurns > 0) {
    showToast({
      tone: "info",
      title: "A guest turn is still running",
      message: "It keeps running until it ends. Stop it from its chat if you need to.",
    });
  }
  return { revoked, pendingDirectory, failed };
}

/**
 * Stops shares at the account directory, with no computer needed: the share
 * window and lists of a computer that is off, or a share of another
 * computer. The lane's computer drops a connected guest on its next grant
 * read (about 30 seconds) and refuses every new connection at once.
 */
export async function revokeGivenShares(
  entries: readonly Pick<LaneShareGivenEntry, "grantId" | "receiverEmail" | "receiverLabel">[],
): Promise<{ revoked: number; failed: string[] }> {
  let revoked = 0;
  const failed: string[] = [];
  for (const entry of entries) {
    try {
      await window.ade.laneShareGuest.revokeGiven({ grantId: entry.grantId });
      markLaneShareRevokePending(entry.grantId, false);
      revoked += 1;
    } catch (error) {
      failed.push(`${laneShareGuestLabel(entry, "A guest")}: ${laneShareProblem(error).message}`);
    }
  }
  if (failed.length > 0) {
    showRevokeFailures(failed, entries.length);
  } else if (revoked > 0) {
    showToast({ tone: "success", title: revoked === 1 ? "Share stopped" : `${revoked} shares stopped` });
  }
  return { revoked, failed };
}

/** "Stop sharing with all": a confirm, then every live share of the lane. */
export async function stopSharingLaneWithAll(args: {
  laneName: string;
  shares: readonly LaneShareGivenEntry[];
  pin: OpenProjectBinding | null;
  listKey: string | null;
}): Promise<void> {
  if (args.shares.length === 0) return;
  const people = args.shares.length === 1 ? "1 person" : `${args.shares.length} people`;
  const ok = await confirmDialog({
    title: "Stop sharing this lane?",
    message: `${people} lose access to ${args.laneName} now. A guest turn that already started keeps running.`,
    confirmLabel: "Stop sharing",
    destructive: true,
  });
  if (!ok) return;
  await revokeLaneShares(args.shares, args.pin, args.listKey);
}

/** How long Remove can be undone before the share stops. */
export const LANE_SHARE_UNDO_MS = 6_000;
const pendingRemovals = new Map<string, { timer: ReturnType<typeof setTimeout>; revoke: () => void }>();

/**
 * The window closes or reloads inside an Undo window: the owner already saw
 * the person go, so the revoke is sent now (the main process finishes it).
 */
function flushPendingRemovals(): void {
  for (const [grantId, pending] of [...pendingRemovals]) {
    clearTimeout(pending.timer);
    pendingRemovals.delete(grantId);
    pending.revoke();
  }
}
let flushOnPageHide = false;

/**
 * Remove with Undo: the person leaves the list now, and the share stops when
 * the 6 seconds pass without an Undo. The guest keeps access during those
 * seconds; nothing is told to the directory until then. The timer is the
 * window's, so closing the popover does not cancel it, and a window that
 * closes or reloads first sends the revoke on its way out (`pagehide`).
 */
export function removeLaneShareWithUndo(args: {
  entry: Pick<LaneShareGivenEntry, "grantId" | "receiverEmail">;
  name: string;
  pin: OpenProjectBinding | null;
  listKey: string | null;
}): void {
  const { entry } = args;
  if (pendingRemovals.has(entry.grantId)) return;
  markLaneShareRemoving(entry.grantId, true);
  const toastId = `lane-share-remove-${entry.grantId}`;
  const revoke = () => {
    void revokeLaneShares([entry], args.pin, args.listKey).finally(() => markLaneShareRemoving(entry.grantId, false));
  };
  const timer = setTimeout(() => {
    pendingRemovals.delete(entry.grantId);
    revoke();
  }, LANE_SHARE_UNDO_MS);
  pendingRemovals.set(entry.grantId, { timer, revoke });
  if (!flushOnPageHide) {
    flushOnPageHide = true;
    window.addEventListener("pagehide", flushPendingRemovals);
  }
  showToast({
    id: toastId,
    tone: "info",
    title: `Removed ${args.name}`,
    message: `They lose access in ${Math.round(LANE_SHARE_UNDO_MS / 1000)} seconds.`,
    durationMs: LANE_SHARE_UNDO_MS,
    actions: [{ label: "Undo", onClick: () => { undoLaneShareRemoval(entry.grantId); } }],
  });
}

/** Keeps a share `removeLaneShareWithUndo` was about to revoke (the toast's or the panel's Undo). */
export function undoLaneShareRemoval(grantId: string): void {
  const pending = pendingRemovals.get(grantId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingRemovals.delete(grantId);
  markLaneShareRemoving(grantId, false);
  dismissToast(`lane-share-remove-${grantId}`);
}
