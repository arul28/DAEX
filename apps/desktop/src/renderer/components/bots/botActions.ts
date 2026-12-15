import { BRAND } from "../../../shared/brand";
import type { BotSummary } from "../../../shared/types/bots";
import { writeBotPart } from "../../state/botsStore";
import { botRecordOf } from "./avatar/botLookRegistry";

/**
 * Deletes a scout for good, as the person: the same path as the Delete
 * section in its settings. The desktop window's registry write is the only
 * caller allowed to write a delete (the action bus and `daex scouts delete`
 * refuse it), so this helper is used only by renderer screens with a confirm.
 */
export async function deleteBotAsPerson(bot: BotSummary): Promise<void> {
  const api = window.ade?.bots;
  if (!api) throw new Error(`This build can't delete ${BRAND.BOTS_NOUN} yet.`);
  const deletedAt = new Date().toISOString();
  // The record says deleted, and the tombstone (never written over) makes it final.
  const record = await api.registryWrite({ part: "bot", botId: bot.id, value: botRecordOf(bot, { deletedAt }) });
  if (!record.ok) throw new Error(record.message ?? "Couldn't delete it.");
  await writeBotPart({ part: "deleted", botId: bot.id, value: { v: 1, deletedAt } });
}
