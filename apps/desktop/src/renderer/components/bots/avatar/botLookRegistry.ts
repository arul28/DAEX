import { ctoBotIdFor, ctoBotScopeFor, normalizeBotName } from "../../../../shared/botRegistry";
import type { BotId, BotLook, BotRecord, BotSummary } from "../../../../shared/types/bots";
import { botsSnapshot, useBot, writeBotPart } from "../../../state/botsStore";

/**
 * The account's scouts as the avatar needs them: each one's record (look,
 * name). One copy: this reads the scouts store (`state/botsStore.ts`), which
 * reads the registry once and again on a registry event, never on a timer,
 * and drops it on a sign-out or a change of account. Until the preload has
 * `bots` (older builds) every lookup is null and callers keep the old CTO look.
 */

/** One scout's record, or null (not known, deleted, or no registry on this build). */
export function useBotRecord(botId: BotId | null | undefined): BotSummary | null {
  return useBot(botId);
}

/** A project's CTO scout id from its git origin, or null for a project with none. */
const ctoIdByOrigin = new Map<string, BotId | null>();

export function ctoBotIdForOrigin(origin: string | null | undefined): BotId | null {
  if (!origin) return null;
  // A hash per render of a busy page adds up; the answer never changes.
  if (!ctoIdByOrigin.has(origin)) {
    const scope = ctoBotScopeFor({ origin });
    ctoIdByOrigin.set(origin, scope ? ctoBotIdFor(scope) : null);
  }
  return ctoIdByOrigin.get(origin) ?? null;
}

/** The look of a project's CTO scout, or null while it has none (not carried over yet). */
export function useCtoBot(origin: string | null | undefined): BotSummary | null {
  return useBotRecord(ctoBotIdForOrigin(origin));
}

/**
 * Saves a scout's look in its registry record (`bots.bot.<id>`, any client
 * may write it). Shown at once; the registry event confirms it. A failed
 * write puts the old record back and throws.
 */
export async function writeBotLook(bot: BotSummary, look: BotLook): Promise<void> {
  const latest = latestBot(bot);
  await writeBotPart({ part: "bot", botId: latest.id, value: botRecordOf(latest, { look }) });
}

/**
 * The scout as the store holds it now. A registry write copies the whole
 * record, and the store applies each write at once, so a write built from the
 * store keeps a change another write made since the caller's last render.
 */
function latestBot(bot: BotSummary): BotSummary {
  return botsSnapshot().byId.get(bot.id) ?? bot;
}

/** Saves a scout's name in its registry record: every client draws it from there. */
export async function renameBot(bot: BotSummary, name: string): Promise<void> {
  await updateBotRecord(bot, { name });
}

/** Writes a scout's name and/or personality to the registry; a no-op when neither changes. */
export async function updateBotRecord(
  bot: BotSummary,
  change: { name?: string | null; personality?: BotRecord["personality"] | null },
): Promise<void> {
  const latest = latestBot(bot);
  const name = change.name ? normalizeBotName(change.name) : "";
  const nextName = name && name !== latest.name ? name : undefined;
  const nextPersonality = change.personality && change.personality !== latest.personality ? change.personality : undefined;
  if (!nextName && !nextPersonality) return;
  await writeBotPart({ part: "bot", botId: latest.id, value: botRecordOf(latest, { name: nextName, personality: nextPersonality }) });
}

/** A scout's registry record, with a change. */
export function botRecordOf(bot: BotSummary, change: Partial<Pick<BotRecord, "name" | "look" | "personality" | "deletedAt">> = {}): BotRecord {
  const personality = change.personality ?? bot.personality;
  return {
    v: 1,
    id: bot.id,
    kind: bot.kind,
    name: change.name ?? bot.name,
    look: change.look ?? bot.look,
    ...(personality ? { personality } : {}),
    createdAt: bot.createdAt,
    createdBy: bot.createdBy,
    deletedAt: change.deletedAt !== undefined ? change.deletedAt : bot.deletedAt ?? null,
  };
}

export function botLookKey(look: BotLook | null | undefined): string {
  return look ? `${look.animal}:${look.color}:${look.skin ?? "natural"}` : "";
}
