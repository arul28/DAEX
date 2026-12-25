import type { ReactNode } from "react";
import { BRAND } from "../../../shared/brand";
import type { BotSummary } from "../../../shared/types/bots";
import { writeBotPart } from "../../state/botsStore";
import { borrowedLead } from "../cloudLane/borrowedLead";
import { borrowedRunnersWarningForChats } from "../cloudLane/cloudRunnerDeleteNotice";
import { botRecordOf } from "./avatar/botLookRegistry";

/** The one confirm copy for deleting a scout; the settings Delete section and the rail share it. */
export function deleteBotConfirmCopy(bot: BotSummary): {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
} {
  const runnerWarning = borrowedRunnersWarningForChats([], "scout", null, [bot.status?.sessionId]);
  const baseMessage = bot.kind === "cto"
    ? `Its chat, memory, routines and local triggers go for good on every computer. You can set up a new ${BRAND.BOT_NOUN} for this project anytime.`
    : "Its chat, memory, routines and local triggers go for good, on every computer.";
  return {
    title: `Delete ${bot.name}?`,
    message: borrowedLead(runnerWarning, baseMessage),
    confirmLabel: "Delete",
    cancelLabel: "Keep it",
  };
}

/**
 * Deletes a scout for good, as the person: the same path as the Delete
 * section in its settings. The desktop window's registry write is the only
 * caller allowed to write a delete (the action bus and `daex scouts delete`
 * refuse it), so this helper is used only by renderer screens with a confirm.
 * One `bot` write plans the tombstone first and then the record with
 * `deletedAt`, so the store's optimistic update and rollback happen once.
 */
export async function deleteBotAsPerson(bot: BotSummary): Promise<void> {
  const deletedAt = new Date().toISOString();
  await writeBotPart({ part: "bot", botId: bot.id, value: botRecordOf(bot, { deletedAt }) });
}
