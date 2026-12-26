import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  Archive,
  Bell,
  BellSlash,
  CaretDown,
  DotsThree,
  House,
  MagnifyingGlass,
  Plus,
  PushPin,
  PushPinSlash,
  SpinnerGap,
  Stack,
  Trash,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { BRAND } from "../../../shared/brand";
import type { BotGroup, BotSummary } from "../../../shared/types/bots";
import {
  isBotSendQueued,
  isBotStartFailed,
  refreshBots,
  useBotGroups,
  useBotsById,
  useBotsLoad,
  useBotPins,
} from "../../state/botsStore";
import { useProjectSidebarOverlayActive } from "../app/projectSidebar/ProjectSidebarSlot";
import { awakeHomeMachine, useBotHomeResolver } from "../bots/botHome";
import { useAccountMachines } from "../../lib/account";
import { botMatchesQuery } from "../bots/botRail";
import { SponsoredSidebarCard } from "../chat/sponsored/SponsoredSidebarCard";
import { ContextMenu } from "../ui/ContextMenu";
import { cn } from "../ui/cn";
import type { PersonalChatRow } from "./personalChatMachines";
import { ChatRow, NewMenu, RAIL_ICON_BUTTON, ScoutRow } from "./RailRows";
import {
  buildRailLayout,
  RAIL_GROUP_MIME,
  RAIL_ITEMS_MIME,
  sameDrop,
  type ChatItem,
  type DropTarget,
  type RailItem,
  type RailLayout,
  type RailScoutsConfig,
  type RowMenuState,
  type ScoutItem,
} from "./railModel";
import { usePoppedOutKeys } from "../popout/popoutChats";
import { buildRailMenuEntries, railMenuLabel, railMenuTestId, type RailMenuContext } from "./railMenu";
import { sessionPreview, sessionTitle } from "./sessionHelpers";
import { useRailActions } from "./useRailActions";
import "./rail.css";

export type { RailScoutsConfig };

/** The rail as a drawer over the page at phone width (the Scouts rail, Scout Settings). */
export const PERSONAL_RAIL_DRAWER_CLASS = "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-2xl";

/** A machine whose chats could not be read. */
export type UnreadMachine = { id: string; name: string; message: string | null };

const EMPTY_IDS: ReadonlySet<string> = new Set();
const WIDE_RAIL_MEDIA_QUERY = "(min-width: 768px)";

function useIsWideSidebarRail(): boolean {
  const [wide, setWide] = useState(() => (
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(WIDE_RAIL_MEDIA_QUERY).matches
      : true
  ));
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(WIDE_RAIL_MEDIA_QUERY);
    setWide(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setWide(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return wide;
}

export type ProjectlessSidebarProps = {
  standalone: boolean;
  unreadMachines: readonly UnreadMachine[];
  onRetryMachines: () => void;
  /** Every loaded chat, in its machine list order; the rail filters it by search. */
  rows: readonly PersonalChatRow[];
  /** A chat's account pin id (`chat:<machineKey>:<sessionId>`), or null while its machine key isn't known. */
  pinIdOf: (session: PersonalChatRow) => string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  /** The chat open in the pane. */
  selectedId: string | null;
  onOpenChat: (rowId: string) => void;
  onRenameChat: (rowId: string, title: string) => Promise<void> | void;
  onArchiveChats: (rowIds: string[], unarchive: boolean) => Promise<void> | void;
  onStopChats: (rowIds: string[]) => void;
  /** Deletes the given chats after the rail's confirm; answers the ids it deleted. */
  onDeleteChats: (rowIds: string[]) => Promise<string[]>;
  onOpenInBrowserTab?: (rowId: string) => void;
  browserAvailable?: boolean;
  boundMachineId?: string | null;
  onMakeScoutChat?: (session: PersonalChatRow) => void;
  showArchived?: boolean;
  onToggleArchived?: () => void;
  onNewChat: () => void;
  onNewBot?: () => void;
  onBack: () => void;
  mobileListOpen: boolean;
  /** The Scouts tab's scouts (absent on a plain chats rail). */
  railScouts?: RailScoutsConfig;
  /** A menu request from the open chat's header ⋯ button, anchored in client pixels. */
  openRowMenuRequest?: { rowId: string; x: number; y: number; token: number } | null;
};

export function ProjectlessSidebar({
  standalone,
  unreadMachines,
  onRetryMachines,
  rows,
  pinIdOf,
  loading,
  query,
  onQueryChange,
  selectedId,
  onOpenChat,
  onRenameChat,
  onArchiveChats,
  onStopChats,
  onDeleteChats,
  onOpenInBrowserTab,
  browserAvailable = false,
  boundMachineId = null,
  onMakeScoutChat,
  showArchived = false,
  onToggleArchived,
  onNewChat,
  onNewBot,
  onBack,
  mobileListOpen,
  railScouts,
  openRowMenuRequest = null,
}: ProjectlessSidebarProps) {
  const byId = useBotsById();
  const pins = useBotPins();
  const groups = useBotGroups();
  const { load: botsLoad, message: botsMessage } = useBotsLoad();
  const resolveHome = useBotHomeResolver(true);

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(EMPTY_IDS);
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [menu, setMenu] = useState<RowMenuState | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget>(null);

  const chatPinIdByRowId = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of rows) {
      const pin = pinIdOf(session);
      if (pin) map.set(session.rowId, pin);
    }
    return map;
  }, [pinIdOf, rows]);

  const hasScouts = railScouts != null;
  const needle = query.trim().toLowerCase();
  const searching = needle.length > 0;
  const allScoutItems = useMemo<ScoutItem[]>(
    () => (hasScouts ? [...byId.values()].map((bot) => ({ id: bot.id, kind: "scout", bot })) : []),
    [byId, hasScouts],
  );
  const scoutItems = useMemo(
    () => (searching ? allScoutItems.filter((item) => botMatchesQuery(item.bot, query)) : allScoutItems),
    [allScoutItems, query, searching],
  );
  const scouts = useMemo(() => scoutItems.map((item) => item.bot), [scoutItems]);
  // A home not connected here can still be on: the account's list says which.
  const { machines: accountMachines } = useAccountMachines(scouts.some((bot) => resolveHome(bot).offline));
  const allChatItems = useMemo<ChatItem[]>(
    () => rows.map((session) => ({ id: session.rowId, kind: "chat", session })),
    [rows],
  );
  const chatItems = useMemo<ChatItem[]>(
    () => (searching
      ? allChatItems.filter((item) => `${sessionTitle(item.session)} ${sessionPreview(item.session)} ${item.session.machineName ?? ""}`.toLowerCase().includes(needle))
      : allChatItems),
    [allChatItems, needle, searching],
  );
  // Menus resolve against every loaded item, so the open chat's header menu
  // keeps its actions even while a search hides that chat from the rail.
  const itemById = useMemo(() => {
    const map = new Map<string, RailItem>();
    for (const item of allScoutItems) map.set(item.id, item);
    for (const item of allChatItems) map.set(item.id, item);
    return map;
  }, [allChatItems, allScoutItems]);
  const pinnedPinSet = useMemo(() => new Set(pins), [pins]);

  const layout = useMemo((): RailLayout => buildRailLayout({
    showArchived,
    scoutItems,
    chatItems,
    chatPinIdByRowId,
    groups,
    pins,
    itemById,
    expandCollapsed: searching,
  }), [chatItems, chatPinIdByRowId, groups, itemById, pins, scoutItems, showArchived, searching]);

  const shownGroups = searching ? layout.groups.filter((section) => section.items.length > 0) : layout.groups;

  // A selected item that leaves the rail (deleted, filtered out, archived) leaves the selection with it.
  useEffect(() => {
    setSelectedIds((current) => {
      if (current.size === 0) return current;
      const visible = new Set(layout.allOrderedIds);
      const next = new Set([...current].filter((id) => visible.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [layout.allOrderedIds]);

  // Switching between live and archived chats clears the selection and any open menu.
  const archivedViewRef = useRef(showArchived);
  useEffect(() => {
    if (archivedViewRef.current === showArchived) return;
    archivedViewRef.current = showArchived;
    setSelectedIds(EMPTY_IDS);
    setAnchorId(null);
    setMenu(null);
    setDropTarget(null);
  }, [showArchived]);

  // The open chat's header ⋯ button opens the row's menu here.
  useEffect(() => {
    if (!openRowMenuRequest) return;
    setMenu({ kind: "row", x: openRowMenuRequest.x, y: openRowMenuRequest.y, anchorId: openRowMenuRequest.rowId, targetIds: [openRowMenuRequest.rowId] });
  }, [openRowMenuRequest]);

  const activeItemId = selectedId ?? railScouts?.selectedBotId ?? null;
  const selectedItemIds = useMemo(
    () => layout.allOrderedIds.filter((id) => selectedIds.has(id)),
    [layout.allOrderedIds, selectedIds],
  );
  const selectedItems = useMemo(
    () => selectedItemIds.map((id) => itemById.get(id)).filter((item): item is RailItem => Boolean(item)),
    [itemById, selectedItemIds],
  );

  const clearSelection = useCallback(() => {
    setSelectedIds(EMPTY_IDS);
    setAnchorId(null);
    setMenu(null);
  }, []);

  // Esc clears the multi-selection wherever focus is in the rail (a row, a
  // toolbar button, the scroll column), while a menu or text field keeps its
  // own Escape.
  useEffect(() => {
    if (selectedIds.size === 0) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("[role='menu'], input, textarea, [contenteditable='true']")) return;
      event.preventDefault();
      clearSelection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clearSelection, selectedIds.size]);

  const itemsForIds = useCallback(
    (ids: readonly string[]): RailItem[] => ids.map((id) => itemById.get(id)).filter((item): item is RailItem => Boolean(item)),
    [itemById],
  );

  const pinIdOfItem = useCallback(
    (item: RailItem): string | null => (item.kind === "scout" ? item.bot.id : chatPinIdByRowId.get(item.id) ?? null),
    [chatPinIdByRowId],
  );

  const {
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
  } = useRailActions({
    groups,
    pins,
    itemsForIds,
    pinIdOfItem,
    onRenameChat,
    onDeleteChats,
    setMenu,
    setSelectedIds,
  });

  /* ── Selection, menus and drag ── */

  const handleItemClick = useCallback((id: string, event: ReactMouseEvent) => {
    const useRange = event.shiftKey;
    const useToggle = event.metaKey || event.ctrlKey;
    if (useRange) {
      const order = layout.rangeOrderedIds;
      const anchor = [anchorId, activeItemId, id]
        .find((candidate) => candidate != null && order.includes(candidate)) ?? id;
      const from = order.indexOf(anchor);
      const to = order.indexOf(id);
      if (from >= 0 && to >= 0) {
        const [start, end] = from <= to ? [from, to] : [to, from];
        setSelectedIds(new Set(order.slice(start, end + 1)));
        setAnchorId(anchor);
        return;
      }
    }
    if (useToggle || useRange) {
      setSelectedIds((current) => {
        const next = new Set(current);
        if (next.size === 0 && activeItemId && activeItemId !== id && layout.rangeOrderedIds.includes(activeItemId)) next.add(activeItemId);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      setAnchorId(id);
      return;
    }
    setSelectedIds(EMPTY_IDS);
    setAnchorId(id);
    setMenu(null);
    const item = itemById.get(id);
    if (!item) return;
    if (item.kind === "scout") railScouts?.onOpen(item.bot.id);
    else onOpenChat(item.session.rowId);
  }, [activeItemId, anchorId, itemById, layout.rangeOrderedIds, onOpenChat, railScouts]);

  const openRowMenu = useCallback((id: string, position: { x: number; y: number }) => {
    if (selectedIds.size > 0 && !selectedIds.has(id)) {
      setSelectedIds(EMPTY_IDS);
      setAnchorId(id);
    }
    const targetIds = selectedIds.size > 1 && selectedIds.has(id) ? selectedItemIds : [id];
    setMenu({ kind: "row", x: position.x, y: position.y, anchorId: id, targetIds });
  }, [selectedIds, selectedItemIds]);

  const openGroupMenu = useCallback((group: BotGroup, position: { x: number; y: number }) => {
    setMenu({ kind: "group", x: position.x, y: position.y, groupId: group.id });
  }, []);

  const openToolbarGroupMenu = useCallback((position: { x: number; y: number }) => {
    setMenu({ kind: "move", x: position.x, y: position.y, targetIds: selectedItemIds });
  }, [selectedItemIds]);

  const onDragStartRow = useCallback((id: string, event: ReactDragEvent) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-rail-no-drag]")) {
      event.preventDefault();
      return;
    }
    const ids = selectedIds.size > 1 && selectedIds.has(id) ? selectedItemIds : [id];
    event.dataTransfer.setData(RAIL_ITEMS_MIME, JSON.stringify(ids));
    event.dataTransfer.effectAllowed = "move";
    setMenu(null);
  }, [selectedIds, selectedItemIds]);

  const onDragStartGroup = useCallback((group: BotGroup, event: ReactDragEvent) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-rail-no-drag]")) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.setData(RAIL_GROUP_MIME, group.id);
    event.dataTransfer.effectAllowed = "move";
    setMenu(null);
  }, []);

  const onDragEndRow = useCallback(() => {
    setDropTarget(null);
  }, []);

  const handleCardDragOver = useCallback((event: ReactDragEvent, target: DropTarget) => {
    if (!target) return;
    const types = Array.from(event.dataTransfer.types);
    const hasItems = types.includes(RAIL_ITEMS_MIME);
    const hasGroup = types.includes(RAIL_GROUP_MIME);
    if (!hasItems && !hasGroup) return;
    if (hasGroup && target.kind !== "group") return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTarget(target);
  }, []);

  const handleCardDragLeave = useCallback((event: ReactDragEvent, target: DropTarget) => {
    // During a drag `relatedTarget` is null even when the pointer only moved
    // between two children of the same card; only a real move to another
    // element outside this card clears its highlight.
    const next = event.relatedTarget as Node | null;
    if (!next || event.currentTarget.contains(next)) return;
    setDropTarget((current) => (sameDrop(current, target) ? null : current));
  }, []);

  const handleDrop = useCallback((event: ReactDragEvent, target: DropTarget) => {
    event.preventDefault();
    const itemsRaw = event.dataTransfer.getData(RAIL_ITEMS_MIME);
    const groupRaw = event.dataTransfer.getData(RAIL_GROUP_MIME);
    setDropTarget(null);
    if (itemsRaw) {
      let ids: string[] = [];
      try {
        const parsed: unknown = JSON.parse(itemsRaw);
        if (Array.isArray(parsed)) ids = parsed.filter((id): id is string => typeof id === "string");
      } catch {
        return;
      }
      if (ids.length === 0) return;
      if (target?.kind === "group") void moveItemsToGroup(ids, target.id);
      else if (target?.kind === "pinned") void pinItems(itemsForIds(ids), true);
      else if (target?.kind === "rest") void moveItemsToRest(ids);
      return;
    }
    if (groupRaw && target?.kind === "group" && groupRaw !== target.id) {
      void reorderGroup(groupRaw, target.id);
    }
  }, [itemsForIds, moveItemsToGroup, moveItemsToRest, pinItems, reorderGroup]);

  const cardDropProps = useCallback((target: DropTarget) => ({
    onDragOver: (event: ReactDragEvent) => handleCardDragOver(event, target),
    onDragLeave: (event: ReactDragEvent) => handleCardDragLeave(event, target),
    onDrop: (event: ReactDragEvent) => handleDrop(event, target),
    "data-drop": sameDrop(dropTarget, target) ? "true" : undefined,
  }), [dropTarget, handleCardDragLeave, handleCardDragOver, handleDrop]);

  const focusRow = useCallback((id: string) => {
    const row = Array.from(document.querySelectorAll<HTMLElement>("[data-rail-item-id]"))
      .find((element) => element.dataset.railItemId === id);
    const button = row?.querySelector<HTMLButtonElement>(".ade-rail-row-main");
    button?.focus();
    button?.scrollIntoView({ block: "nearest" });
  }, []);

  const handleListKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, [contenteditable='true']")) return;
    const rowId = target.closest<HTMLElement>("[data-rail-item-id]")?.dataset.railItemId ?? null;
    const mod = event.metaKey || event.ctrlKey;
    switch (event.key) {
      case "Escape": {
        if (selectedIds.size === 0) return;
        event.preventDefault();
        clearSelection();
        return;
      }
      case "Delete":
      case "Backspace": {
        const ids = selectedItemIds.length > 0 ? selectedItemIds : rowId ? [rowId] : [];
        if (ids.length === 0) return;
        event.preventDefault();
        void deleteItems(ids);
        return;
      }
      case "ArrowDown":
      case "ArrowUp": {
        const order = layout.rangeOrderedIds;
        if (order.length === 0) return;
        event.preventDefault();
        const from = rowId ?? activeItemId;
        const index = from ? order.indexOf(from) : -1;
        const step = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex = index < 0
          ? (step > 0 ? 0 : order.length - 1)
          : Math.min(order.length - 1, Math.max(0, index + step));
        const nextId = order[nextIndex]!;
        if (event.shiftKey) {
          const anchor = [anchorId, from].find((candidate) => candidate != null && order.includes(candidate)) ?? nextId;
          const anchorIndex = order.indexOf(anchor);
          const [start, end] = anchorIndex <= nextIndex ? [anchorIndex, nextIndex] : [nextIndex, anchorIndex];
          setSelectedIds(new Set(order.slice(start, end + 1)));
          setAnchorId(anchor);
        }
        focusRow(nextId);
        return;
      }
      case "a":
      case "A": {
        if (!mod || layout.rangeOrderedIds.length === 0) return;
        event.preventDefault();
        setSelectedIds(new Set(layout.rangeOrderedIds));
        setAnchorId(layout.rangeOrderedIds[0]!);
        return;
      }
      default:
    }
  }, [activeItemId, anchorId, clearSelection, deleteItems, focusRow, layout.rangeOrderedIds, selectedIds.size, selectedItemIds]);

  const poppedOutKeys = usePoppedOutKeys();
  const menuContext: RailMenuContext = {
    groups,
    pinnedPinSet,
    itemsForIds,
    pinIdOfItem,
    railScouts,
    showArchived,
    boundMachineId,
    browserAvailable,
    poppedOutKeys,
    onMakeScoutChat,
    onStopChats,
    onOpenInBrowserTab,
    onArchiveChats,
    pinItems,
    setScoutsMuted,
    promptRenameScout,
    promptRenameChat,
    deleteItems,
    promptNewGroup,
    promptRenameGroup,
    shiftGroup,
    removeGroup,
    moveItemsToGroup,
    removeItemsFromGroup,
    markScoutsRead,
    clearSelection,
  };
  const menuEntries = menu ? buildRailMenuEntries(menu, menuContext) : [];
  const menuLabel = railMenuLabel(menu);
  const menuTestId = railMenuTestId(menu);

  /* ── Toolbar ── */

  const toolbarScouts = selectedItems.filter((item): item is ScoutItem => item.kind === "scout").map((item) => item.bot);
  const toolbarPinnable = selectedItems.filter((item) => pinIdOfItem(item) != null);
  const toolbarUnpinned = toolbarPinnable.filter((item) => !pinnedPinSet.has(pinIdOfItem(item)!));
  const toolbarUnmuted = toolbarScouts.filter((bot) => !bot.muted);
  const selectionToolbar = selectedItemIds.length > 0 ? (
    <div className="ade-rail-toolbar" data-testid="scouts-selection-toolbar" role="toolbar" aria-label="Selected items">
      <span className="ade-rail-toolbar-count">{selectedItemIds.length} selected</span>
      {toolbarPinnable.length > 0 ? (
        <button
          type="button"
          className="ade-rail-toolbar-btn"
          onClick={() => void pinItems(toolbarUnpinned.length > 0 ? toolbarUnpinned : toolbarPinnable, toolbarUnpinned.length > 0)}
        >
          {toolbarUnpinned.length > 0 ? <PushPin size={11} /> : <PushPinSlash size={11} />}
          {toolbarUnpinned.length > 0 ? "Pin" : "Unpin"}
        </button>
      ) : null}
      {toolbarScouts.length > 0 ? (
        <button
          type="button"
          className="ade-rail-toolbar-btn"
          onClick={() => {
            const mute = toolbarUnmuted.length > 0;
            void setScoutsMuted(mute ? toolbarUnmuted : toolbarScouts.filter((bot) => bot.muted), mute);
          }}
        >
          {toolbarUnmuted.length > 0 ? <BellSlash size={11} /> : <Bell size={11} />}
          {toolbarUnmuted.length > 0 ? "Mute" : "Unmute"}
        </button>
      ) : null}
      {toolbarPinnable.length > 0 ? (
        <button
          type="button"
          className="ade-rail-toolbar-btn"
          title="Move to group"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            openToolbarGroupMenu({ x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <Stack size={11} /> Group
        </button>
      ) : null}
      <button
        type="button"
        className="ade-rail-toolbar-btn ade-rail-toolbar-danger"
        title={`Delete ${selectedItemIds.length} selected`}
        onClick={() => void deleteItems(selectedItemIds)}
      >
        <Trash size={11} /> Delete
      </button>
      <button
        type="button"
        className="ade-rail-toolbar-clear"
        onClick={clearSelection}
        aria-label="Clear selection"
        title="Clear selection"
      >
        <X size={11} />
      </button>
    </div>
  ) : null;

  /* ── Render ── */

  const renderScoutRow = (item: ScoutItem) => {
    const home = resolveHome(item.bot);
    return (
      <ScoutRow
        key={item.id}
        bot={item.bot}
        active={railScouts?.selectedBotId === item.id && selectedId == null}
        selected={selectedIds.has(item.id)}
        pinned={pinnedPinSet.has(item.id)}
        homeLabel={home.label}
        offline={home.offline}
        awake={awakeHomeMachine(item.bot, home, accountMachines) != null}
        queued={isBotSendQueued(item.id)}
        startFailed={isBotStartFailed(item.id)}
        menuOpen={menu?.kind === "row" && menu.anchorId === item.id}
        onClick={handleItemClick}
        onMenu={openRowMenu}
        onDragStart={onDragStartRow}
        onDragEnd={onDragEndRow}
      />
    );
  };
  const renderChatRow = (item: ChatItem) => (
    <ChatRow
      key={item.id}
      session={item.session}
      active={selectedId === item.id}
      selected={selectedIds.has(item.id)}
      pinned={pinnedPinSet.has(chatPinIdByRowId.get(item.id) ?? "")}
      menuOpen={menu?.kind === "row" && menu.anchorId === item.id}
      onClick={handleItemClick}
      onMenu={openRowMenu}
      onDragStart={onDragStartRow}
      onDragEnd={onDragEndRow}
    />
  );

  const renderItem = (item: RailItem) => (item.kind === "scout" ? renderScoutRow(item) : renderChatRow(item));

  const scoutsEmptyLine = botsLoad === "unavailable" && byId.size === 0 ? (
    <p className="ade-rail-note ade-rail-note--crit" role="status" title={botsMessage ?? undefined} data-testid="bot-rail-read-failed">
      <span className="min-w-0 truncate">{`Couldn't load your ${BRAND.BOTS_NOUN}.`}</span>
      <button type="button" className="ade-rail-retry" onClick={() => void refreshBots()}>Retry</button>
    </p>
  ) : botsLoad === "loading" && byId.size === 0 ? (
    <div className="ade-rail-loading"><SpinnerGap size={15} className="animate-spin" /></div>
  ) : (
    <p className="ade-rail-note">
      {searching ? `No ${BRAND.BOTS_NOUN} match.` : `No ${BRAND.BOTS_NOUN} yet. Press + to make one.`}
    </p>
  );

  const chatsEmpty = loading ? (
    <div className="ade-rail-loading"><SpinnerGap size={15} className="animate-spin" /></div>
  ) : (
    <p className="ade-rail-note">
      {searching ? "No chats match." : showArchived ? "No archived chats." : "No chats yet. Press + to start one."}
    </p>
  );

  const renderGroupCard = (section: { group: BotGroup; items: RailItem[] }) => {
    const { group, items } = section;
    const collapsed = !searching && group.collapsed === true;
    const groupDrop = cardDropProps({ kind: "group", id: group.id });
    return (
      <section
        key={group.id}
        className="ade-rail-card ade-rail-group"
        data-rail-group-id={group.id}
        data-collapsed={collapsed ? "true" : undefined}
        aria-label={group.name}
        {...groupDrop}
      >
        <div
          className="ade-rail-card-head"
          draggable
          title="Drag to reorder"
          onDragStart={(event) => onDragStartGroup(group, event)}
          onDragEnd={onDragEndRow}
        >
          <button
            type="button"
            className="ade-rail-group-toggle"
            onClick={() => toggleGroupCollapsed(group)}
            aria-expanded={!collapsed}
          >
            <CaretDown size={10} weight="bold" aria-hidden className={cn("ade-rail-caret", collapsed && "is-collapsed")} />
            <span className="ade-rail-card-title">{group.name}</span>
            <span className="ade-rail-count">{items.length}</span>
          </button>
          <button
            type="button"
            className={cn("ade-rail-card-more", menu?.kind === "group" && menu.groupId === group.id && "is-open")}
            data-rail-no-drag
            draggable={false}
            aria-label={`Actions for ${group.name}`}
            aria-haspopup="menu"
            aria-expanded={menu?.kind === "group" && menu.groupId === group.id}
            onClick={(event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              openGroupMenu(group, { x: rect.right - 180, y: rect.bottom + 4 });
            }}
          >
            <DotsThree size={15} weight="bold" />
          </button>
        </div>
        {!collapsed ? (
          <div className="ade-rail-card-body">
            {items.length > 0 ? items.map(renderItem) : (
              <div className="ade-rail-drop">Drop scouts or chats here</div>
            )}
          </div>
        ) : null}
      </section>
    );
  };

  const isWideRail = useIsWideSidebarRail();
  const railReplaced = useProjectSidebarOverlayActive();
  const unreadNames = unreadMachines.map((machine) => (machine.name === THIS_MACHINE_NAME ? "this computer" : machine.name)).join(", ");
  const searchLabel = showArchived ? "Search archived chats" : railScouts ? `Search ${BRAND.BOTS_NOUN} and chats` : "Search chats";

  return (
    <aside className={cn(
      "ade-rail relative w-[300px] shrink-0",
      PERSONAL_RAIL_DRAWER_CLASS,
      "max-md:w-[min(88vw,320px)]",
      !mobileListOpen && "max-md:hidden",
    )}>
      <div className="relative z-10 flex h-full min-h-0 flex-col">
        <div className="ade-rail-head">
          {standalone ? (
            <button type="button" onClick={onBack} className={RAIL_ICON_BUTTON} aria-label="Back to home">
              <House size={15} />
            </button>
          ) : null}
          <div className="ade-rail-search-wrap">
            <MagnifyingGlass size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[var(--shell-sidebar-item-fg)]" />
            <input
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder={showArchived ? searchLabel : "Search"}
              aria-label={searchLabel}
              className="ade-rail-search"
            />
          </div>
          {onToggleArchived ? (
            <button
              type="button"
              onClick={onToggleArchived}
              aria-pressed={showArchived}
              aria-label={showArchived ? "Back to chats" : "Show archived chats"}
              title={showArchived ? "Back to chats" : "Archived chats"}
              className={cn(RAIL_ICON_BUTTON, showArchived && "!bg-[var(--kit-active)] !text-fg")}
            >
              <Archive size={15} />
            </button>
          ) : null}
          {onNewBot ? (
            <NewMenu
              onNewBot={() => { clearSelection(); onNewBot(); }}
              onNewChat={() => { clearSelection(); onNewChat(); }}
              onNewGroup={() => { clearSelection(); void promptNewGroup(); }}
            />
          ) : (
            <button type="button" className={cn(RAIL_ICON_BUTTON, "text-fg/80")} onClick={() => { clearSelection(); onNewChat(); }} aria-label="New chat" title="New chat" data-testid="rail-new-button">
              <Plus size={15} />
            </button>
          )}
        </div>
        {selectionToolbar}
        <div className="ade-rail-scroll" onKeyDown={handleListKeyDown} data-testid="rail-sections">
          {showArchived ? (
            <section className="ade-rail-card" aria-label="Archived chats">
              <div className="ade-rail-card-head">
                <span className="ade-rail-card-title">Archived chats</span>
                <span className="ade-rail-count">{layout.archived.length}</span>
              </div>
              <div className="ade-rail-card-body">
                {layout.archived.length > 0 ? layout.archived.map(renderItem) : chatsEmpty}
              </div>
            </section>
          ) : (
            <>
              {layout.pinned.length > 0 ? (
                <section
                  className="ade-rail-card"
                  aria-label="Pinned"
                  data-rail-section="pinned"
                  {...cardDropProps({ kind: "pinned" })}
                >
                  <div className="ade-rail-card-head">
                    <PushPin size={11} weight="fill" aria-hidden className="ade-rail-card-icon" />
                    <span className="ade-rail-card-title">Pinned</span>
                    <span className="ade-rail-count">{layout.pinned.length}</span>
                  </div>
                  <div className="ade-rail-card-body">
                    {layout.pinned.map(renderItem)}
                  </div>
                </section>
              ) : null}
              {shownGroups.map(renderGroupCard)}
              {railScouts && (layout.restScouts.length > 0 || scouts.length === 0) ? (
                <section
                  className="ade-rail-card"
                  aria-label={BRAND.BOTS_TAB_LABEL}
                  data-rail-section="scouts"
                  {...cardDropProps({ kind: "rest" })}
                >
                  <div className="ade-rail-card-head">
                    <span className="ade-rail-card-title">{BRAND.BOTS_TAB_LABEL}</span>
                    <span className="ade-rail-count">{layout.restScouts.length}</span>
                  </div>
                  <div className="ade-rail-card-body">
                    {layout.restScouts.length > 0 ? layout.restScouts.map(renderItem) : scoutsEmptyLine}
                  </div>
                </section>
              ) : null}
              {(layout.restChats.length > 0 || chatItems.length === 0 || (searching && layout.pinned.length === 0 && shownGroups.length === 0)) ? (
                <section
                  className="ade-rail-card"
                  aria-label="Chats"
                  data-rail-section="chats"
                  {...cardDropProps({ kind: "rest" })}
                >
                  <div className="ade-rail-card-head">
                    <span className="ade-rail-card-title">Chats</span>
                    <span className="ade-rail-count">{layout.restChats.length}</span>
                  </div>
                  <div className="ade-rail-card-body">
                    {layout.restChats.length > 0 ? layout.restChats.map(renderItem) : chatsEmpty}
                  </div>
                </section>
              ) : null}
            </>
          )}
        </div>
        {!showArchived ? <SponsoredSidebarCard visible={!railReplaced && (isWideRail || mobileListOpen)} /> : null}
        {unreadMachines.length ? (
          <div
            role="status"
            className="flex items-center gap-2 border-t border-fg/[0.06] px-3 py-2 font-sans text-[11px] text-muted-fg/80"
            title={unreadMachines.map((machine) => `${machine.name}: ${machine.message ?? "its chats could not be read"}`).join("\n")}
          >
            <WarningCircle size={13} aria-hidden className="shrink-0 text-warning" />
            <span className="min-w-0 flex-1 truncate">{`Can't load chats from ${unreadNames}`}</span>
            <button type="button" className="shrink-0 rounded px-1 text-fg/80 hover:bg-fg/[0.06] hover:text-fg" onClick={onRetryMachines}>Retry</button>
          </div>
        ) : null}
      </div>
      <ContextMenu
        menu={menu ? { x: menu.x, y: menu.y } : null}
        entries={menuEntries}
        onClose={() => setMenu(null)}
        label={menuLabel}
        testId={menuTestId}
        portal
      />
    </aside>
  );
}
