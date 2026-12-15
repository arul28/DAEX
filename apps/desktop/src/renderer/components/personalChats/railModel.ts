import type { BotId, BotGroup, BotSummary } from "../../../shared/types/bots";
import { botRestOrder } from "../bots/botRail";
import type { PersonalChatRow } from "./personalChatMachines";

export const RAIL_ITEMS_MIME = "application/x-ade-rail-items";
export const RAIL_GROUP_MIME = "application/x-ade-rail-group";

/** The Scouts tab's scout side of the rail: the scout open, and where its rows go. */
export type RailScoutsConfig = {
  selectedBotId: BotId | null;
  onOpen: (id: BotId) => void;
  onOpenSettings: (id: BotId) => void;
};

export type ScoutItem = { id: string; kind: "scout"; bot: BotSummary };
export type ChatItem = { id: string; kind: "chat"; session: PersonalChatRow };
export type RailItem = ScoutItem | ChatItem;

export type RowMenuState =
  | { kind: "row"; x: number; y: number; anchorId: string; targetIds: string[] }
  | { kind: "group"; x: number; y: number; groupId: string }
  | { kind: "move"; x: number; y: number; targetIds: string[] };

export type DropTarget = { kind: "group"; id: string } | { kind: "pinned" } | { kind: "rest" } | null;

export type RailLayout = {
  pinned: RailItem[];
  groups: { group: BotGroup; items: RailItem[] }[];
  restScouts: RailItem[];
  restChats: RailItem[];
  archived: RailItem[];
  /** Every item shown, in visual order (including items inside folded groups). */
  allOrderedIds: string[];
  /** The items a range click or arrow key walks, in visual order (folded groups skipped). */
  rangeOrderedIds: string[];
};

export function sameDrop(a: DropTarget, b: DropTarget): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "group" && b.kind === "group") return a.id === b.id;
  return true;
}

export function buildRailLayout({
  showArchived,
  scoutItems,
  chatItems,
  chatPinIdByRowId,
  groups,
  pins,
  itemById,
  expandCollapsed = false,
}: {
  showArchived: boolean;
  scoutItems: readonly ScoutItem[];
  chatItems: readonly ChatItem[];
  chatPinIdByRowId: ReadonlyMap<string, string>;
  groups: readonly BotGroup[];
  pins: readonly string[];
  itemById: ReadonlyMap<string, RailItem>;
  /** A search temporarily opens matching groups without changing their saved fold state. */
  expandCollapsed?: boolean;
}): RailLayout {
  if (showArchived) {
    const pinnedArchived: { item: RailItem; index: number }[] = [];
    const restArchived: RailItem[] = [];
    const pinIndex = new Map(pins.map((id, index) => [id, index] as const));
    for (const item of chatItems) {
      const pin = chatPinIdByRowId.get(item.id);
      const index = pin ? pinIndex.get(pin) : undefined;
      if (index !== undefined) pinnedArchived.push({ item, index });
      else restArchived.push(item);
    }
    pinnedArchived.sort((a, b) => a.index - b.index);
    const archived = [...pinnedArchived.map((entry) => entry.item), ...restArchived];
    const ids = archived.map((item) => item.id);
    return { pinned: [], groups: [], restScouts: [], restChats: [], archived, allOrderedIds: ids, rangeOrderedIds: ids };
  }
  const pinIndex = new Map(pins.map((id, index) => [id, index] as const));
  const pinToItem = new Map<string, RailItem>();
  for (const item of scoutItems) pinToItem.set(item.bot.id, item);
  for (const item of chatItems) {
    const pin = chatPinIdByRowId.get(item.id);
    if (pin) pinToItem.set(pin, item);
  }
  const pinned: { item: RailItem; index: number }[] = [];
  for (const item of [...scoutItems, ...chatItems]) {
    const pin = item.kind === "scout" ? item.bot.id : chatPinIdByRowId.get(item.id);
    const index = pin ? pinIndex.get(pin) : undefined;
    if (index !== undefined) pinned.push({ item, index });
  }
  pinned.sort((a, b) => a.index - b.index);
  const pinnedItems = pinned.map((entry) => entry.item);
  const placed = new Set(pinnedItems.map((item) => item.id));
  const groupList = groups.map((group) => {
    const items: RailItem[] = [];
    for (const member of group.members) {
      const item = pinToItem.get(member);
      if (!item || placed.has(item.id)) continue;
      placed.add(item.id);
      items.push(item);
    }
    return { group, items };
  });
  const restScoutBots: BotSummary[] = [];
  for (const item of scoutItems) {
    if (placed.has(item.id)) continue;
    placed.add(item.id);
    restScoutBots.push(item.bot);
  }
  const restScouts = botRestOrder(restScoutBots)
    .map((bot) => itemById.get(bot.id))
    .filter((item): item is RailItem => Boolean(item));
  const restChats = chatItems.filter((item) => !placed.has(item.id));
  const allOrderedIds: string[] = [];
  const rangeOrderedIds: string[] = [];
  const push = (item: RailItem, rangeVisible: boolean) => {
    allOrderedIds.push(item.id);
    if (rangeVisible) rangeOrderedIds.push(item.id);
  };
  for (const item of pinnedItems) push(item, true);
  for (const section of groupList) {
    const expanded = expandCollapsed || section.group.collapsed !== true;
    for (const item of section.items) push(item, expanded);
  }
  for (const item of restScouts) push(item, true);
  for (const item of restChats) push(item, true);
  return { pinned: pinnedItems, groups: groupList, restScouts, restChats, archived: [], allOrderedIds, rangeOrderedIds };
}
