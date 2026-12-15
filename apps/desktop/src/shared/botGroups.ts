import { normalizeBotGroupName } from "./botRegistry";
import { BOT_GROUP_MEMBERS_MAX, BOT_GROUPS_MAX, type BotGroup } from "./types/bots";

/**
 * Pure edits to the account's groups (`bots.groups`). Every helper returns a
 * new array (or the same array when nothing changes), keeps group order and
 * member order, and keeps each item in at most one group. The renderer shows
 * the result at once and writes the whole row through `updateBotGroups`.
 */

function copyGroup(group: BotGroup): BotGroup {
  return { id: group.id, name: group.name, ...(group.collapsed ? { collapsed: true } : {}), members: [...group.members] };
}

export function addBotGroup(groups: readonly BotGroup[], group: BotGroup): readonly BotGroup[] {
  if (groups.length >= BOT_GROUPS_MAX) return groups;
  const name = normalizeBotGroupName(group.name);
  if (!name || groups.some((held) => held.id === group.id)) return groups;
  return [...groups, { ...copyGroup(group), name }];
}

export function renameBotGroup(groups: readonly BotGroup[], id: string, name: string): readonly BotGroup[] {
  const next = normalizeBotGroupName(name);
  if (!next) return groups;
  let changed = false;
  const out = groups.map((group) => {
    if (group.id !== id || group.name === next) return group;
    changed = true;
    return { ...group, name: next };
  });
  return changed ? out : groups;
}

/** Removes the group only: its members stay and become ungrouped. */
export function deleteBotGroup(groups: readonly BotGroup[], id: string): readonly BotGroup[] {
  if (!groups.some((group) => group.id === id)) return groups;
  return groups.filter((group) => group.id !== id);
}

export function setBotGroupCollapsed(groups: readonly BotGroup[], id: string, collapsed: boolean): readonly BotGroup[] {
  let changed = false;
  const out = groups.map((group) => {
    if (group.id !== id || (group.collapsed === true) === collapsed) return group;
    changed = true;
    const { collapsed: _collapsed, ...rest } = group;
    return collapsed ? { ...rest, collapsed: true } : rest;
  });
  return changed ? out : groups;
}

/** Moves a group one place up (-1) or down (+1); the ends stay put. */
export function moveBotGroup(groups: readonly BotGroup[], id: string, direction: -1 | 1): readonly BotGroup[] {
  const from = groups.findIndex((group) => group.id === id);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= groups.length) return groups;
  const out = [...groups];
  const [moved] = out.splice(from, 1);
  out.splice(to, 0, moved!);
  return out;
}

/** Drags `fromId` to `targetId`'s place: before it when moving up, at its old slot when moving down. */
export function reorderBotGroup(groups: readonly BotGroup[], fromId: string, targetId: string): readonly BotGroup[] {
  if (fromId === targetId) return groups;
  const from = groups.findIndex((group) => group.id === fromId);
  const target = groups.findIndex((group) => group.id === targetId);
  if (from < 0 || target < 0) return groups;
  const out = [...groups];
  const [moved] = out.splice(from, 1);
  const insertAt = out.findIndex((group) => group.id === targetId);
  if (insertAt < 0) return groups;
  out.splice(insertAt, 0, moved!);
  return out;
}

/** The group `itemId` belongs to, or null when it is ungrouped. */
export function botGroupOfItem(groups: readonly BotGroup[], itemId: string): BotGroup | null {
  return groups.find((group) => group.members.includes(itemId)) ?? null;
}

/** Puts items in one group (the end, in the order given), removing them from any other group. */
export function assignBotGroupItems(
  groups: readonly BotGroup[],
  itemIds: readonly string[],
  groupId: string,
): readonly BotGroup[] {
  const wanted = [...new Set(itemIds)];
  const target = groups.find((group) => group.id === groupId);
  if (!target || wanted.length === 0) return groups;
  if (wanted.every((id) => target.members.includes(id))) return groups;
  const moving = new Set(wanted);
  return groups.map((group) => {
    if (group.id === groupId) {
      const kept = group.members.filter((id) => !moving.has(id));
      const added = wanted.filter((id) => !kept.includes(id));
      return { ...group, members: [...kept, ...added].slice(0, BOT_GROUP_MEMBERS_MAX) };
    }
    if (!group.members.some((id) => moving.has(id))) return group;
    return { ...group, members: group.members.filter((id) => !moving.has(id)) };
  });
}

export function removeBotGroupItems(groups: readonly BotGroup[], itemIds: readonly string[]): readonly BotGroup[] {
  const removing = new Set(itemIds);
  if (removing.size === 0 || !groups.some((group) => group.members.some((id) => removing.has(id)))) return groups;
  return groups.map((group) => (
    group.members.some((id) => removing.has(id))
      ? { ...group, members: group.members.filter((id) => !removing.has(id)) }
      : group
  ));
}
