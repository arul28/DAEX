import { useSyncExternalStore } from "react";
import { BRAND } from "../../../shared/brand";
import type { CloudLaneWorkLane } from "../../../shared/cloudLaneLife";
import { requestCloudSavedChatsRead } from "../../state/crossMachineLanes";
import { confirmDialog } from "../ui/dialog";
import { cloudLaneWorkState, deleteCloudLane } from "./cloudLaneActions";
import { readBorrowedComputersAgain } from "./cloudRunnerDeleteNotice";

/**
 * Where a cloud lane's delete is, by computer, for the surfaces that show the
 * lane (the dashboard's row and its building): `checking` while ADE reads its
 * work, `deleting` once the computer is going, `deleted` once it is gone (kept
 * a short while, so the row leaves at once instead of waiting for the next
 * read of the list). Nothing polls; each delete sets and clears its own entry.
 */
export type CloudLaneDeletePhase = "checking" | "deleting" | "deleted";

let deletes: ReadonlyMap<string, CloudLaneDeletePhase> = new Map();
const deleteListeners = new Set<() => void>();
/** A deleted computer's entry stays this long; the list has dropped it long before. */
const DELETED_KEEP_MS = 60_000;

export function setCloudLaneDeletePhase(instanceId: string, phase: CloudLaneDeletePhase | null): void {
  if ((deletes.get(instanceId) ?? null) === phase) return;
  const next = new Map(deletes);
  if (phase) next.set(instanceId, phase);
  else next.delete(instanceId);
  deletes = next;
  for (const listener of deleteListeners) listener();
  if (phase === "deleted") {
    window.setTimeout(() => {
      if (deletes.get(instanceId) === "deleted") setCloudLaneDeletePhase(instanceId, null);
    }, DELETED_KEEP_MS);
  }
}

/** Whether the computer's delete is on its way: a second one does nothing. */
export function cloudLaneDeleteUnderWay(instanceId: string): boolean {
  const phase = deletes.get(instanceId);
  return phase === "checking" || phase === "deleting";
}

function subscribeDeletes(listener: () => void): () => void {
  deleteListeners.add(listener);
  return () => {
    deleteListeners.delete(listener);
  };
}
const readDeletes = () => deletes;

/** Every cloud lane delete under way (or just done) in this window, by computer. */
export function useCloudLaneDeletes(): ReadonlyMap<string, CloudLaneDeletePhase> {
  return useSyncExternalStore(subscribeDeletes, readDeletes, readDeletes);
}

/** An awake computer's check is read again when the person took longer than this to confirm. */
const CHECK_FRESH_MS = 60_000;

export type CloudLaneRemoval =
  /** `copied`: DAEX saved its work first, for the undo. `chatsLeft`: chats that should have gone are still there. */
  | { deleted: true; copied: boolean; chatsLeft: boolean }
  /** `message` null: the person kept it. `later`: nothing broke, it can't go yet. */
  | { deleted: false; message: string | null; later?: boolean };

/**
 * Deletes a cloud lane with its computer, account level (no pin), as the
 * person confirmed it. The one place that calls the delete: it never deletes
 * work the person didn't see. Work that is, or may be, only there is saved
 * first; when that fails it asks once more. Throws when the account can't be
 * asked.
 */
export async function removeCloudLane(input: {
  instanceId: string;
  laneName: string;
  keepChats: boolean;
  onlyChats?: readonly string[];
  /** The check that the person confirmed. */
  work: { lines: readonly CloudLaneWorkLane[]; unchecked: boolean; copyKept: boolean; restedAt?: number; readAt: number };
  onStep: (message: string) => void;
}): Promise<CloudLaneRemoval> {
  const { instanceId, laneName, work, onStep } = input;
  if (cloudLaneDeleteUnderWay(instanceId)) return { deleted: false, message: "It is being deleted already." };
  let deleted = false;
  try {
    setCloudLaneDeletePhase(instanceId, "checking");
    const mayLose = work.unchecked || work.lines.length > 0;
    if (!mayLose && work.restedAt == null && Date.now() - work.readAt > CHECK_FRESH_MS) {
      onStep("Checking for work that isn't on GitHub…");
      const now = await cloudLaneWorkState(instanceId);
      if (now.unpushed !== false) return { deleted: false, message: "It has new work since the check. Delete it again to see it." };
    }
    setCloudLaneDeletePhase(instanceId, "deleting");
    // A rest already saved it.
    const saveFirst = mayLose && work.copyKept && work.restedAt == null;
    const remove = (save: boolean) => {
      onStep(save ? "Saving a copy of its work…" : "Deleting…");
      return deleteCloudLane(instanceId, {
        skipCheck: true,
        keepChats: input.keepChats,
        ...(input.onlyChats ? { onlyChats: input.onlyChats } : {}),
        ...(work.restedAt != null ? { onlyIfRestedAt: work.restedAt } : {}),
        ...(save ? { saveFirst: true } : {}),
      });
    };
    let done = await remove(saveFirst);
    let copied = mayLose && work.copyKept;
    if (!done.ok && done.notSaved) {
      const anyway = await confirmDialog({
        title: `${BRAND.NAME} couldn't save a copy of ${laneName}`,
        message: `${done.message} If you delete it now, work that isn't on GitHub is gone.`,
        tone: "warning",
        confirmLabel: "Delete without a copy",
        destructive: true,
      });
      if (!anyway) return { deleted: false, message: null };
      copied = false;
      done = await remove(false);
    }
    if (!done.ok) return { deleted: false, message: done.message, ...(done.retryLater ? { later: true } : {}) };
    deleted = true;
    setCloudLaneDeletePhase(instanceId, "deleted");
    // Its chats went, or move to the lanes without a computer: the list says so now, not after its 30 s wait.
    requestCloudSavedChatsRead();
    readBorrowedComputersAgain();
    return { deleted: true, copied, chatsLeft: done.chatsKept && !input.keepChats && !input.onlyChats };
  } finally {
    if (!deleted) setCloudLaneDeletePhase(instanceId, null);
  }
}
