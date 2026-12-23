import type { ChatEventWait } from "../../../shared/chatEventWait";
import { confirmDialog } from "../ui/dialog/confirm";
import { eventWaitOwner } from "./eventWaitPresentation";

/** Asks before a wait is cancelled, the same way everywhere. Aborting `signal` withdraws the question. */
export function confirmCancelEventWait(wait: ChatEventWait, signal?: AbortSignal): Promise<boolean> {
  return confirmDialog({
    title: `Cancel "${wait.title}"?`,
    message: `${eventWaitOwner(wait)} won't be woken when it happens.`,
    confirmLabel: "Cancel wait",
    cancelLabel: "Keep waiting",
    destructive: true,
    signal,
  });
}
