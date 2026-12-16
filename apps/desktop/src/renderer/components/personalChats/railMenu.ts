import {
  AppWindow,
  ArrowUpRight,
  Archive,
  ArrowCounterClockwise,
  Bell,
  BellSlash,
  CheckCircle,
  Copy,
  FolderSimple,
  GearSix,
  PencilSimple,
  Plus,
  PushPin,
  PushPinSlash,
  Stack,
  Stop,
  Trash,
  X,
} from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { POPOUT_COPY, popoutKey, type PopoutTarget } from "../../../shared/popout";
import { botBadges } from "../../../shared/botRegistry";
import type { BotGroup, BotSummary } from "../../../shared/types/bots";
import { showToast } from "../app/toast/toastStore";
import { BotsFrontFaceIcon } from "../bots/BotsCluster";
import { popOutChat, popoutOffered } from "../popout/popoutChats";
import type { ContextMenuEntry } from "../ui/ContextMenu";
import type { PersonalChatRow } from "./personalChatMachines";
import type { ChatItem, RailItem, RailScoutsConfig, RowMenuState, ScoutItem } from "./railModel";

function copyToClipboard(text: string, what: string): void {
  void navigator.clipboard.writeText(text).catch(() => {
    showToast({ title: `Could not copy ${what}`, tone: "error" });
  });
}

export type RailMenuActions = {
  pinItems: (items: readonly RailItem[], pinned: boolean) => Promise<void> | void;
  setScoutsMuted: (scouts: readonly BotSummary[], muted: boolean) => Promise<void> | void;
  promptRenameScout: (bot: BotSummary) => Promise<void> | void;
  promptRenameChat: (session: PersonalChatRow) => Promise<void> | void;
  deleteItems: (targetIds: readonly string[]) => Promise<void> | void;
  promptNewGroup: (targetIds?: readonly string[]) => Promise<void> | void;
  promptRenameGroup: (group: BotGroup) => Promise<void> | void;
  shiftGroup: (group: BotGroup, direction: -1 | 1) => void;
  removeGroup: (group: BotGroup) => Promise<void> | void;
  moveItemsToGroup: (itemIds: readonly string[], groupId: string) => Promise<void> | void;
  removeItemsFromGroup: (itemIds: readonly string[]) => Promise<void> | void;
  markScoutsRead: (scouts: readonly BotSummary[]) => void;
  clearSelection: () => void;
};

export type RailMenuContext = RailMenuActions & {
  groups: readonly BotGroup[];
  pinnedPinSet: ReadonlySet<string>;
  itemsForIds: (ids: readonly string[]) => RailItem[];
  pinIdOfItem: (item: RailItem) => string | null;
  railScouts?: RailScoutsConfig;
  showArchived: boolean;
  boundMachineId: string | null;
  browserAvailable: boolean;
  /** The chats that have their own window now. */
  poppedOutKeys: ReadonlySet<string>;
  onMakeScoutChat?: (session: PersonalChatRow) => void;
  onStopChats: (rowIds: string[]) => void;
  onOpenInBrowserTab?: (rowId: string) => void;
  onArchiveChats: (rowIds: string[], unarchive: boolean) => Promise<void> | void;
};

function popoutTargetOfItem(item: RailItem): PopoutTarget | null {
  if (item.kind === "scout") return { kind: "scout", botId: item.bot.id, title: item.bot.name };
  const { session } = item;
  return session.archivedAt ? null : {
    kind: "personal",
    sessionId: session.sessionId,
    machineId: session.machineId,
    machineName: session.machineName,
    title: session.title?.trim() || "Chat",
  };
}

function buildMoveToGroupEntries(targetIds: readonly string[], ctx: RailMenuContext): ContextMenuEntry[] {
  const items = ctx.itemsForIds(targetIds);
  const memberIds = items.map(ctx.pinIdOfItem).filter((member): member is string => member != null);
  if (memberIds.length === 0) return [];
  const entries: ContextMenuEntry[] = ctx.groups.map((group) => {
    const inGroup = memberIds.every((id) => group.members.includes(id));
    return {
      kind: "item",
      key: `group:${group.id}`,
      label: group.name,
      icon: inGroup ? CheckCircle : FolderSimple,
      title: inGroup ? "Remove from group" : `Move to ${group.name}`,
      onSelect: () => {
        if (inGroup) void ctx.removeItemsFromGroup(targetIds);
        else void ctx.moveItemsToGroup(targetIds, group.id);
      },
    };
  });
  if (entries.length > 0) entries.push({ kind: "separator", key: "group-sep" });
  entries.push({
    kind: "item",
    key: "group-new",
    label: "New group…",
    icon: Plus,
    onSelect: () => void ctx.promptNewGroup(targetIds),
  });
  const inAnyGroup = ctx.groups.some((group) => memberIds.some((id) => group.members.includes(id)));
  if (inAnyGroup) {
    entries.push({
      kind: "item",
      key: "group-remove",
      label: "Remove from group",
      icon: X,
      onSelect: () => void ctx.removeItemsFromGroup(targetIds),
    });
  }
  return entries;
}

function buildGroupEntries(group: BotGroup, ctx: RailMenuContext): ContextMenuEntry[] {
  const index = ctx.groups.findIndex((entry) => entry.id === group.id);
  return [
    { kind: "item", key: "rename", label: "Rename", icon: PencilSimple, onSelect: () => void ctx.promptRenameGroup(group) },
    { kind: "item", key: "up", label: "Move up", icon: Stack, disabled: index <= 0, onSelect: () => ctx.shiftGroup(group, -1) },
    { kind: "item", key: "down", label: "Move down", icon: Stack, disabled: index < 0 || index >= ctx.groups.length - 1, onSelect: () => ctx.shiftGroup(group, 1) },
    { kind: "separator", key: "sep" },
    { kind: "item", key: "delete", label: "Delete group", icon: Trash, danger: true, onSelect: () => void ctx.removeGroup(group) },
  ];
}

function buildRowEntries(state: Extract<RowMenuState, { kind: "row" }>, ctx: RailMenuContext): ContextMenuEntry[] {
  const items = ctx.itemsForIds(state.targetIds);
  if (items.length === 0) return [];
  const targetScouts = items.filter((item): item is ScoutItem => item.kind === "scout").map((item) => item.bot);
  const targetChats = items.filter((item): item is ChatItem => item.kind === "chat").map((item) => item.session);
  const single = items.length === 1 ? items[0]! : null;
  const total = items.length;
  const entries: ContextMenuEntry[] = [];
  if (total > 1) entries.push({ kind: "label", key: "count", label: `${total} selected` });

  const pinnable = items
    .map((item) => ({ item, pinId: ctx.pinIdOfItem(item) }))
    .filter((entry): entry is { item: RailItem; pinId: string } => entry.pinId != null);
  if (pinnable.length > 0) {
    const unpinned = pinnable.filter((entry) => !ctx.pinnedPinSet.has(entry.pinId));
    if (unpinned.length === 0) {
      entries.push({
        kind: "item",
        key: "unpin",
        label: "Unpin",
        icon: PushPinSlash,
        onSelect: () => void ctx.pinItems(pinnable.map((entry) => entry.item), false),
      });
    } else {
      entries.push({
        kind: "item",
        key: "pin",
        label: "Pin",
        icon: PushPin,
        hint: unpinned.length < total ? `${unpinned.length} of ${total}` : undefined,
        onSelect: () => void ctx.pinItems(unpinned.map((entry) => entry.item), true),
      });
    }
  }

  if (single?.kind === "scout") {
    entries.push({ kind: "item", key: "rename", label: "Rename", icon: PencilSimple, onSelect: () => void ctx.promptRenameScout(single.bot) });
  } else if (single?.kind === "chat") {
    entries.push({ kind: "item", key: "rename", label: "Rename", icon: PencilSimple, onSelect: () => void ctx.promptRenameChat(single.session) });
  }

  const popoutTarget = !popoutOffered() || !single ? null : popoutTargetOfItem(single);
  if (popoutTarget) {
    entries.push({
      kind: "item",
      key: "pop-out",
      label: ctx.poppedOutKeys.has(popoutKey(popoutTarget)) ? POPOUT_COPY.focus : POPOUT_COPY.popOut,
      icon: ArrowUpRight,
      onSelect: () => void popOutChat(popoutTarget),
    });
  }

  if (targetScouts.length > 0) {
    const unmuted = targetScouts.filter((bot) => !bot.muted);
    const allMuted = unmuted.length === 0;
    entries.push(allMuted
      ? {
          kind: "item",
          key: "unmute",
          label: "Unmute",
          icon: Bell,
          onSelect: () => void ctx.setScoutsMuted(targetScouts.filter((bot) => bot.muted), false),
        }
      : {
          kind: "item",
          key: "mute",
          label: "Mute",
          icon: BellSlash,
          hint: unmuted.length < targetScouts.length ? `${unmuted.length} of ${targetScouts.length}` : undefined,
          onSelect: () => void ctx.setScoutsMuted(unmuted, true),
        });
  }

  const moveEntries = buildMoveToGroupEntries(state.targetIds, ctx);
  if (moveEntries.length > 0) {
    entries.push({
      kind: "submenu",
      key: "move-group",
      label: "Move to group",
      icon: Stack,
      entries: moveEntries,
      testId: "rail-menu-move-group",
    });
  }

  if (targetScouts.length > 0) {
    const unreadScouts = targetScouts.filter((bot) => botBadges(bot).unread);
    if (unreadScouts.length > 0) {
      entries.push({
        kind: "item",
        key: "mark-read",
        label: "Mark read",
        icon: CheckCircle,
        hint: unreadScouts.length < targetScouts.length ? `${unreadScouts.length} of ${targetScouts.length}` : undefined,
        onSelect: () => ctx.markScoutsRead(unreadScouts),
      });
    } else if (single?.kind === "scout") {
      entries.push({
        kind: "item",
        key: "mark-read",
        label: "Mark read",
        icon: CheckCircle,
        disabled: true,
        title: "Already read",
        onSelect: () => ctx.markScoutsRead([single.bot]),
      });
    }
  }

  if (single?.kind === "scout") {
    entries.push({
      kind: "item",
      key: "settings",
      label: "Open settings",
      icon: GearSix,
      onSelect: () => ctx.railScouts?.onOpenSettings(single.bot.id),
    });
  }

  if (single?.kind === "chat") {
    const session = single.session;
    if (ctx.onMakeScoutChat && !session.archivedAt) {
      entries.push({
        kind: "item",
        key: "make-scout",
        label: `Make this a ${BRAND.BOT_NOUN}`,
        icon: BotsFrontFaceIcon,
        title: "The chat and its history become a scout's chat, living on its computer",
        onSelect: () => ctx.onMakeScoutChat?.(session),
      });
    }
    if (ctx.onOpenInBrowserTab && ctx.browserAvailable && (ctx.boundMachineId == null || session.machineId === ctx.boundMachineId)) {
      entries.push({
        kind: "item",
        key: "browser-tab",
        label: "Open in the Browser tab",
        icon: AppWindow,
        onSelect: () => ctx.onOpenInBrowserTab?.(session.rowId),
      });
    }
  }

  const activeChats = targetChats.filter((session) => session.status === "active");
  if (activeChats.length > 0) {
    entries.push({
      kind: "item",
      key: "stop",
      label: "Stop",
      icon: Stop,
      title: "Stop the turn in progress",
      hint: activeChats.length < targetChats.length ? `${activeChats.length} of ${targetChats.length}` : undefined,
      onSelect: () => ctx.onStopChats(activeChats.map((session) => session.rowId)),
    });
  }

  if (targetChats.length > 0) {
    entries.push({
      kind: "item",
      key: "copy-id",
      label: targetChats.length > 1 ? "Copy chat IDs" : "Copy chat ID",
      icon: Copy,
      onSelect: () => copyToClipboard(targetChats.map((session) => session.sessionId).join("\n"), targetChats.length > 1 ? "chat IDs" : "chat ID"),
    });
  }

  if (total > 1) {
    entries.push({ kind: "item", key: "clear", label: "Clear selection", icon: X, onSelect: ctx.clearSelection });
  }

  if (targetChats.length > 0) {
    entries.push({ kind: "separator", key: "archive-sep" });
    const liveChats = targetChats.filter((session) => !session.archivedAt);
    const archivedChats = targetChats.filter((session) => session.archivedAt);
    if (liveChats.length > 0 && !ctx.showArchived) {
      entries.push({
        kind: "item",
        key: "archive",
        label: `Archive${liveChats.length > 1 ? ` ${liveChats.length}` : ""}`,
        icon: Archive,
        hint: liveChats.length < targetChats.length ? `${liveChats.length} of ${targetChats.length}` : undefined,
        onSelect: () => void ctx.onArchiveChats(liveChats.map((session) => session.rowId), false),
      });
    }
    if (archivedChats.length > 0) {
      entries.push({
        kind: "item",
        key: "unarchive",
        label: "Unarchive",
        icon: ArrowCounterClockwise,
        onSelect: () => void ctx.onArchiveChats(archivedChats.map((session) => session.rowId), true),
      });
    }
  }

  entries.push({ kind: "separator", key: "delete-sep" });
  entries.push({
    kind: "item",
    key: "delete",
    label: total > 1 ? `Delete ${total}…` : "Delete…",
    icon: Trash,
    danger: true,
    onSelect: () => void ctx.deleteItems(state.targetIds),
  });
  return entries;
}

export function buildRailMenuEntries(state: RowMenuState, ctx: RailMenuContext): ContextMenuEntry[] {
  if (state.kind === "group") {
    const group = ctx.groups.find((entry) => entry.id === state.groupId);
    return group ? buildGroupEntries(group, ctx) : [];
  }
  if (state.kind === "move") return buildMoveToGroupEntries(state.targetIds, ctx);
  return buildRowEntries(state, ctx);
}

export function railMenuLabel(menu: RowMenuState | null): string {
  if (!menu) return "Actions";
  switch (menu.kind) {
    case "group":
      return "Group actions";
    case "move":
      return "Move to group";
    case "row":
      return menu.targetIds.length > 1 ? `${menu.targetIds.length} selected` : "Item actions";
  }
}

export function railMenuTestId(menu: RowMenuState | null): string | undefined {
  if (!menu) return undefined;
  switch (menu.kind) {
    case "group":
      return "rail-group-menu";
    case "move":
      return "rail-move-menu";
    case "row":
      return "rail-row-menu";
  }
}
