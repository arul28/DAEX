import { useCallback, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { BRAND } from "../../../shared/brand";
import {
  botBadges,
  newBotGroupId,
  normalizeBotGroupName,
  normalizeBotName,
} from "../../../shared/botRegistry";
import {
  addBotGroup,
  assignBotGroupItems,
  deleteBotGroup,
  moveBotGroup,
  removeBotGroupItems,
  renameBotGroup,
  reorderBotGroup,
  setBotGroupCollapsed,
} from "../../../shared/botGroups";
import {
  BOT_GROUP_MEMBERS_MAX,
  BOT_GROUP_NAME_MAX_CHARS,
  BOT_GROUPS_MAX,
  BOT_NAME_MAX_CHARS,
  type BotGroup,
  type BotSummary,
} from "../../../shared/types/bots";
import {
  markBotRead,
  updateBotGroups,
  updateBotPins,
  writeBotPart,
} from "../../state/botsStore";
import { showToast } from "../app/toast/toastStore";
import { renameBot } from "../bots/avatar/botLookRegistry";
import { deleteBotAsPerson, deleteBotConfirmCopy } from "../bots/botActions";
import { borrowedLead } from "../cloudLane/borrowedLead";
import { borrowedRunnersWarningForChats, readPersonalBorrowersOnce } from "../cloudLane/cloudRunnerDeleteNotice";
import { confirmDialog, promptDialog } from "../ui/dialog/confirm";
import type { PersonalChatRow } from "./personalChatMachines";
import type { ChatItem, RailItem, RowMenuState, ScoutItem } from "./railModel";
import { errorDetail, sessionTitle } from "./sessionHelpers";

function botNamePromptError(value: string): string | null {
  const folded = value.replace(/\s+/g, " ").trim();
  if (!folded) return "Enter a name.";
  if ([...folded].length > BOT_NAME_MAX_CHARS) return `Names can be at most ${BOT_NAME_MAX_CHARS} characters.`;
  return null;
}

function groupNamePromptError(value: string): string | null {
  const folded = value.replace(/\s+/g, " ").trim();
  if (!folded) return "Enter a group name.";
  if ([...folded].length > BOT_GROUP_NAME_MAX_CHARS) return `Group names can be at most ${BOT_GROUP_NAME_MAX_CHARS} characters.`;
  return null;
}

/** The one confirm copy for deleting scouts and/or chats; every count is named. */
function deleteConfirmCopy(scouts: readonly BotSummary[], chats: readonly PersonalChatRow[]): {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
} {
  if (scouts.length === 1 && chats.length === 0) return deleteBotConfirmCopy(scouts[0]!);
  const borrowed = (subject: "chat" | "chats" | "items") => borrowedRunnersWarningForChats(
    chats.map((chat) => chat.sessionId),
    subject,
    // No project list holds these rows, so their side chats are named here.
    chats.map((chat) => ({ ...chat, id: chat.sessionId })),
    scouts.map((bot) => bot.status?.sessionId),
  );
  if (chats.length === 1 && scouts.length === 0) {
    return {
      title: `Delete "${sessionTitle(chats[0]!)}"?`,
      message: borrowedLead(borrowed("chat"), "This permanently removes the chat and its history."),
      confirmLabel: "Delete",
      cancelLabel: "Keep it",
    };
  }
  if (scouts.length > 0 && chats.length > 0) {
    const total = scouts.length + chats.length;
    const parts = [
      scouts.length ? `${scouts.length} ${scouts.length === 1 ? BRAND.BOT_NOUN : BRAND.BOTS_NOUN}` : "",
      chats.length ? `${chats.length} ${chats.length === 1 ? "chat" : "chats"}` : "",
    ].filter(Boolean).join(" and ");
    return {
      title: `Delete ${parts}?`,
      message: borrowedLead(borrowed("items"), "Their chats and history go for good on every computer."),
      confirmLabel: `Delete ${total}`,
      cancelLabel: "Keep them",
    };
  }
  if (scouts.length > 0) {
    return {
      title: `Delete ${scouts.length} ${BRAND.BOTS_NOUN}?`,
      message: borrowedLead(borrowed("items"), "Their chats, memory, routines and local triggers go for good on every computer."),
      confirmLabel: `Delete ${scouts.length}`,
      cancelLabel: "Keep them",
    };
  }
  return {
    title: `Delete ${chats.length} chats?`,
    message: borrowedLead(borrowed("chats"), "This permanently removes the selected chats and their history."),
    confirmLabel: `Delete ${chats.length}`,
    cancelLabel: "Keep them",
  };
}

export type UseRailActionsInput = {
  groups: readonly BotGroup[];
  pins: readonly string[];
  itemsForIds: (ids: readonly string[]) => RailItem[];
  pinIdOfItem: (item: RailItem) => string | null;
  onRenameChat: (rowId: string, title: string) => Promise<void> | void;
  onDeleteChats: (rowIds: string[]) => Promise<string[]>;
  setMenu: (menu: RowMenuState | null) => void;
  setSelectedIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
};

/** The rail's mutations: pins, mute, rename, delete and every group edit. */
export function useRailActions({
  groups,
  pins,
  itemsForIds,
  pinIdOfItem,
  onRenameChat,
  onDeleteChats,
  setMenu,
  setSelectedIds,
}: UseRailActionsInput) {
  const showError = useCallback((title: string, error: unknown, id?: string) => {
    const message = errorDetail(error);
    showToast({ id, title, message: message || undefined, tone: "error" });
  }, []);

  const pinItems = useCallback(async (items: readonly RailItem[], pinned: boolean) => {
    const ids = items.map(pinIdOfItem).filter((id): id is string => id != null);
    if (ids.length === 0) return;
    try {
      await updateBotPins((current) => (pinned
        ? [...current, ...ids.filter((id) => !current.includes(id))]
        : current.filter((id) => !ids.includes(id))));
    } catch (error) {
      showError(pinned ? "Couldn't pin" : "Couldn't unpin", error);
    }
  }, [pinIdOfItem, showError]);

  const unpinIds = useCallback(async (ids: readonly string[]) => {
    if (!ids.some((id) => pins.includes(id))) return;
    await updateBotPins((current) => current.filter((id) => !ids.includes(id)));
  }, [pins]);

  const unpinAfterChange = useCallback(async (memberIds: readonly string[]) => {
    try {
      await unpinIds(memberIds);
    } catch (error) {
      showError("Couldn't update pins", error);
    }
  }, [showError, unpinIds]);

  const setScoutsMuted = useCallback(async (scoutsToChange: readonly BotSummary[], muted: boolean) => {
    if (scoutsToChange.length === 0) return;
    const results = await Promise.allSettled(scoutsToChange.map((bot) => writeBotPart({ part: "mute", botId: bot.id, value: muted })));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) showError(muted ? "Couldn't mute" : "Couldn't unmute", failure.reason);
  }, [showError]);

  const markScoutsRead = useCallback((scoutsToMark: readonly BotSummary[]) => {
    for (const bot of scoutsToMark) {
      if (botBadges(bot).unread) markBotRead(bot.id);
    }
  }, []);

  const promptRenameScout = useCallback(async (bot: BotSummary) => {
    const value = await promptDialog({
      title: `Rename ${bot.name}`,
      defaultValue: bot.name,
      confirmLabel: "Rename",
      placeholder: `${BRAND.BOT_NOUN} name`,
      validate: botNamePromptError,
    });
    if (value === null) return;
    const name = normalizeBotName(value);
    if (!name || name === bot.name) return;
    try {
      await renameBot(bot, name);
    } catch (error) {
      showError("Couldn't rename", error);
    }
  }, [showError]);

  const promptRenameChat = useCallback(async (session: PersonalChatRow) => {
    const value = await promptDialog({
      title: "Rename chat",
      defaultValue: sessionTitle(session),
      confirmLabel: "Rename",
      placeholder: "Chat name",
      validate: (input) => (input.trim() ? null : "Enter a name."),
    });
    if (value === null) return;
    const title = value.replace(/\s+/g, " ").trim();
    if (!title || title === sessionTitle(session)) return;
    await onRenameChat(session.rowId, title);
  }, [onRenameChat]);

  const deleteItems = useCallback(async (targetIds: readonly string[]) => {
    setMenu(null);
    const items = itemsForIds(targetIds);
    const scoutItemsToDelete = items.filter((item): item is ScoutItem => item.kind === "scout");
    const chatItemsToDelete = items.filter((item): item is ChatItem => item.kind === "chat");
    if (scoutItemsToDelete.length === 0 && chatItemsToDelete.length === 0) return;
    if (chatItemsToDelete.length > 0 && !(await readPersonalBorrowersOnce(chatItemsToDelete.map((item) => item.session.machineId)))) return;
    const copy = deleteConfirmCopy(scoutItemsToDelete.map((item) => item.bot), chatItemsToDelete.map((item) => item.session));
    const confirmed = await confirmDialog({ ...copy, destructive: true });
    if (!confirmed) return;
    const succeeded = new Set<string>();
    let firstError: unknown = null;
    if (chatItemsToDelete.length > 0) {
      const requestedIds = chatItemsToDelete.map((item) => item.session.rowId);
      try {
        const done = await onDeleteChats(requestedIds);
        const doneSet = new Set(done);
        for (const id of requestedIds) if (doneSet.has(id)) succeeded.add(id);
        const missing = requestedIds.filter((id) => !doneSet.has(id));
        if (missing.length > 0) {
          firstError ??= new Error(missing.length === 1
            ? "That chat couldn't be deleted."
            : `${missing.length} chats couldn't be deleted.`);
        }
      } catch (error) {
        firstError ??= error;
      }
    }
    for (const item of scoutItemsToDelete) {
      try {
        await deleteBotAsPerson(item.bot);
        succeeded.add(item.id);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (succeeded.size > 0) {
      setSelectedIds((current) => {
        if (![...succeeded].some((id) => current.has(id))) return current;
        return new Set([...current].filter((id) => !succeeded.has(id)));
      });
    }
    if (firstError != null) {
      const failed = items.length - succeeded.size;
      const title = failed === 1 ? "Couldn't delete 1 item" : `Couldn't delete ${failed} of ${items.length} items`;
      showError(title, firstError, "rail-delete-failed");
    }
  }, [itemsForIds, onDeleteChats, setMenu, setSelectedIds, showError]);

  const promptNewGroup = useCallback(async (itemIds: readonly string[] = []) => {
    setMenu(null);
    if (groups.length >= BOT_GROUPS_MAX) {
      showError("Couldn't create group", new Error(`You can have up to ${BOT_GROUPS_MAX} groups. Delete one to make another.`));
      return;
    }
    const value = await promptDialog({
      title: "New group",
      confirmLabel: "Create",
      placeholder: "Group name",
      validate: groupNamePromptError,
    });
    if (value === null) return;
    const name = normalizeBotGroupName(value);
    if (!name) return;
    const id = newBotGroupId();
    const memberIds = itemsForIds(itemIds).map(pinIdOfItem).filter((member): member is string => member != null);
    try {
      await updateBotGroups((current) => {
        const withGroup = addBotGroup(current, { id, name, members: [] });
        return memberIds.length ? assignBotGroupItems(withGroup, memberIds, id) : withGroup;
      });
    } catch (error) {
      showError("Couldn't create group", error);
      return;
    }
    await unpinAfterChange(memberIds);
  }, [groups.length, itemsForIds, pinIdOfItem, setMenu, showError, unpinAfterChange]);

  const promptRenameGroup = useCallback(async (group: BotGroup) => {
    setMenu(null);
    const value = await promptDialog({
      title: "Rename group",
      defaultValue: group.name,
      confirmLabel: "Rename",
      placeholder: "Group name",
      validate: groupNamePromptError,
    });
    if (value === null) return;
    const name = normalizeBotGroupName(value);
    if (!name || name === group.name) return;
    try {
      await updateBotGroups((current) => renameBotGroup(current, group.id, name));
    } catch (error) {
      showError("Couldn't rename group", error);
    }
  }, [setMenu, showError]);

  const removeGroup = useCallback(async (group: BotGroup) => {
    setMenu(null);
    const confirmed = await confirmDialog({
      title: `Delete group "${group.name}"?`,
      message: "Its scouts and chats stay and move back to ungrouped.",
      confirmLabel: "Delete group",
      cancelLabel: "Keep group",
      destructive: true,
    });
    if (!confirmed) return;
    try {
      await updateBotGroups((current) => deleteBotGroup(current, group.id));
    } catch (error) {
      showError("Couldn't delete group", error);
    }
  }, [setMenu, showError]);

  const toggleGroupCollapsed = useCallback((group: BotGroup) => {
    void updateBotGroups((current) => setBotGroupCollapsed(current, group.id, group.collapsed !== true)).catch((error: unknown) => {
      showError("Couldn't save the group", error);
    });
  }, [showError]);

  const shiftGroup = useCallback((group: BotGroup, direction: -1 | 1) => {
    setMenu(null);
    void updateBotGroups((current) => moveBotGroup(current, group.id, direction)).catch((error: unknown) => {
      showError("Couldn't reorder groups", error);
    });
  }, [setMenu, showError]);

  const reorderGroup = useCallback(async (fromId: string, targetId: string) => {
    if (fromId === targetId) return;
    try {
      await updateBotGroups((current) => reorderBotGroup(current, fromId, targetId));
    } catch (error) {
      showError("Couldn't reorder groups", error);
    }
  }, [showError]);

  const moveItemsToGroup = useCallback(async (itemIds: readonly string[], groupId: string) => {
    setMenu(null);
    const memberIds = itemsForIds(itemIds).map(pinIdOfItem).filter((member): member is string => member != null);
    if (memberIds.length === 0) return;
    if (memberIds.length > BOT_GROUP_MEMBERS_MAX) {
      showError("Couldn't move to group", new Error(`A group can hold up to ${BOT_GROUP_MEMBERS_MAX} items. Remove one to add another.`));
      return;
    }
    try {
      await updateBotGroups((current) => assignBotGroupItems(current, memberIds, groupId));
    } catch (error) {
      showError("Couldn't move to group", error);
      return;
    }
    await unpinAfterChange(memberIds);
  }, [itemsForIds, pinIdOfItem, setMenu, showError, unpinAfterChange]);

  const removeItemsFromGroup = useCallback(async (itemIds: readonly string[]) => {
    setMenu(null);
    const memberIds = itemsForIds(itemIds).map(pinIdOfItem).filter((member): member is string => member != null);
    if (memberIds.length === 0) return;
    try {
      await updateBotGroups((current) => removeBotGroupItems(current, memberIds));
    } catch (error) {
      showError("Couldn't remove from group", error);
    }
  }, [itemsForIds, pinIdOfItem, setMenu, showError]);

  const moveItemsToRest = useCallback(async (itemIds: readonly string[]) => {
    const memberIds = itemsForIds(itemIds).map(pinIdOfItem).filter((member): member is string => member != null);
    if (memberIds.length === 0) return;
    try {
      await updateBotGroups((current) => removeBotGroupItems(current, memberIds));
    } catch (error) {
      showError("Couldn't move items", error);
      return;
    }
    await unpinAfterChange(memberIds);
  }, [itemsForIds, pinIdOfItem, showError, unpinAfterChange]);

  return {
    pinItems,
    setScoutsMuted,
    markScoutsRead,
    promptRenameScout,
    promptRenameChat,
    deleteItems,
    promptNewGroup,
    promptRenameGroup,
    removeGroup,
    toggleGroupCollapsed,
    shiftGroup,
    reorderGroup,
    moveItemsToGroup,
    removeItemsFromGroup,
    moveItemsToRest,
  };
}
