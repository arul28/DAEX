import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  AppWindow,
  Archive,
  ArrowCounterClockwise,
  Bell,
  BellSlash,
  CaretDown,
  ChatCircle,
  CheckCircle,
  Copy,
  Desktop,
  DotsThree,
  FolderSimple,
  GearSix,
  House,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  PushPin,
  PushPinSlash,
  SpinnerGap,
  Stack,
  Stop,
  Trash,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { BRAND } from "../../../shared/brand";
import {
  normalizeBotGroupName,
  normalizeBotName,
  botBadges,
  newBotGroupId,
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
  BOT_GROUP_NAME_MAX_CHARS,
  BOT_NAME_MAX_CHARS,
  type BotGroup,
  type BotId,
  type BotSummary,
} from "../../../shared/types/bots";
import {
  isBotSendQueued,
  markBotRead,
  refreshBots,
  updateBotGroups,
  updateBotPins,
  useBotGroups,
  useBotsById,
  useBotsLoad,
  useBotPins,
  writeBotPart,
} from "../../state/botsStore";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import { renameBot } from "../bots/avatar/botLookRegistry";
import { deleteBotAsPerson } from "../bots/botActions";
import { useBotHomeResolver } from "../bots/botHome";
import { botMatchesQuery, botRestOrder, botRowLine } from "../bots/botRail";
import { BotsFrontFaceIcon } from "../bots/BotsCluster";
import { ContextMenu, type ContextMenuEntry } from "../ui/ContextMenu";
import { confirmDialog, promptDialog } from "../ui/dialog/confirm";
import { showToast } from "../app/toast/toastStore";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "../ui/paneMenuTokens";
import { SponsoredSidebarCard } from "../chat/sponsored/SponsoredSidebarCard";
import { useProjectSidebarOverlayActive } from "../app/projectSidebar/ProjectSidebarSlot";
import { cn } from "../ui/cn";
import { ToolLogo } from "../terminals/ToolLogos";
import { providerChatAccent } from "../chat/chatSurfaceTheme";
import type { PersonalChatRow } from "./personalChatMachines";
import { providerToolType, relativeTime, sessionRowDetail, sessionRowStatus, sessionTitle } from "./sessionHelpers";
import type { SessionStatusTone } from "../../../shared/sessionStatusPresentation";

/** The rail as a drawer over the page at phone width (the Scouts rail, Scout Settings). */
export const PERSONAL_RAIL_DRAWER_CLASS = "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-2xl";

/** Status word colours: blue is work, amber is your move, red is broken. */
const STATUS_TONE_CLASS: Record<SessionStatusTone, string> = {
  blue: "text-sky-300/80",
  violet: "text-violet-300/80",
  amber: "text-amber-300/90",
  emerald: "text-emerald-300/80",
  red: "text-rose-300/85",
  neutral: "text-muted-fg/55",
};

const EMPTY_IDS: ReadonlySet<string> = new Set();
const RAIL_ITEMS_MIME = "application/x-ade-rail-items";
const RAIL_GROUP_MIME = "application/x-ade-rail-group";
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

/** A machine whose chats could not be read. */
export type UnreadMachine = { id: string; name: string; message: string | null };

/** The Scouts tab's scout side of the rail: the scout open, and where its rows go. */
export type RailScoutsConfig = {
  selectedBotId: BotId | null;
  onOpen: (id: BotId) => void;
  onOpenSettings: (id: BotId) => void;
};

type ScoutItem = { id: string; kind: "scout"; bot: BotSummary };
type ChatItem = { id: string; kind: "chat"; session: PersonalChatRow };
type RailItem = ScoutItem | ChatItem;

type RowMenuState =
  | { kind: "row"; x: number; y: number; anchorId: string; targetIds: string[] }
  | { kind: "group"; x: number; y: number; groupId: string }
  | { kind: "move"; x: number; y: number; targetIds: string[] };

type DropTarget = { kind: "group"; id: string } | { kind: "pinned" } | { kind: "rest" } | null;

type RailLayout = {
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

function sameDrop(a: DropTarget, b: DropTarget): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "group" && b.kind === "group") return a.id === b.id;
  return true;
}

function errorDetail(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function copyToClipboard(text: string, what: string): void {
  void navigator.clipboard.writeText(text).catch(() => {
    showToast({ title: `Could not copy ${what}`, tone: "error" });
  });
}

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
  message: string;
  confirmLabel: string;
  cancelLabel: string;
} {
  if (scouts.length === 1 && chats.length === 0) {
    const bot = scouts[0]!;
    return {
      title: `Delete ${bot.name}?`,
      message: bot.kind === "cto"
        ? `Its chat, memory, routines and local triggers go for good on every computer. You can set up a new ${BRAND.BOT_NOUN} for this project anytime.`
        : "Its chat, memory, routines and local triggers go for good, on every computer.",
      confirmLabel: "Delete",
      cancelLabel: "Keep it",
    };
  }
  if (chats.length === 1 && scouts.length === 0) {
    return {
      title: `Delete "${sessionTitle(chats[0]!)}"?`,
      message: "This permanently removes the chat and its history.",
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
      message: "Their chats and history go for good on every computer.",
      confirmLabel: `Delete ${total}`,
      cancelLabel: "Keep them",
    };
  }
  if (scouts.length > 0) {
    return {
      title: `Delete ${scouts.length} ${BRAND.BOTS_NOUN}?`,
      message: "Their chats, memory, routines and local triggers go for good on every computer.",
      confirmLabel: `Delete ${scouts.length}`,
      cancelLabel: "Keep them",
    };
  }
  return {
    title: `Delete ${chats.length} chats?`,
    message: "This permanently removes the selected chats and their history.",
    confirmLabel: `Delete ${chats.length}`,
    cancelLabel: "Keep them",
  };
}

const RAIL_ICON_BUTTON = "kit-icon-btn !h-8 !w-8 shrink-0";

/** The rail's one way to start something: a new scout, chat or group. */
function NewMenu({ onNewBot, onNewChat, onNewGroup }: { onNewBot: () => void; onNewChat: () => void; onNewGroup: () => void }) {
  const items = [
    {
      label: `New ${BRAND.BOT_NOUN}`,
      hint: "Remembers, and works on its own",
      face: <BotAvatar look={{ animal: "fox", color: "orange" }} size={28} />,
      onSelect: onNewBot,
    },
    {
      label: "New chat",
      hint: "One question, no project",
      face: <ChatCircle size={19} className="text-muted-fg/75" />,
      onSelect: onNewChat,
    },
    {
      label: "New group",
      hint: "Organize scouts and chats",
      face: <FolderSimple size={18} className="text-muted-fg/75" />,
      onSelect: onNewGroup,
    },
  ];
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className={cn(RAIL_ICON_BUTTON, "text-fg/80 data-[state=open]:bg-[var(--kit-active)] data-[state=open]:text-fg")}
          aria-label={`New ${BRAND.BOT_NOUN}, chat or group`}
          title={`New ${BRAND.BOT_NOUN}, chat or group`}
          data-onboarding-anchor="new-scout"
          data-testid="rail-new-button"
        >
          <Plus size={15} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={cn(MENU_CONTENT_CLASS, "w-[252px]")} side="bottom" align="end" sideOffset={6} data-testid="rail-new-menu">
          {items.map((item) => (
            <DropdownMenu.Item key={item.label} className={cn(MENU_ITEM_CLASS, "gap-2.5 py-2")} onSelect={item.onSelect}>
              <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center">{item.face}</span>
              <span className="min-w-0">
                <span className="block text-[12.5px] font-medium leading-4 text-fg">{item.label}</span>
                <span className="block text-[11px] leading-4 text-muted-fg/70">{item.hint}</span>
              </span>
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/* ── Rows ── */

type ScoutRowProps = {
  bot: BotSummary;
  active: boolean;
  selected: boolean;
  pinned: boolean;
  homeLabel: string;
  offline: boolean;
  queued: boolean;
  menuOpen: boolean;
  onClick: (id: string, event: ReactMouseEvent) => void;
  onMenu: (id: string, position: { x: number; y: number }) => void;
  onDragStart: (id: string, event: ReactDragEvent) => void;
  onDragEnd: () => void;
};

const ScoutRow = memo(function ScoutRow({
  bot,
  active,
  selected,
  pinned,
  homeLabel,
  offline,
  queued,
  menuOpen,
  onClick,
  onMenu,
  onDragStart,
  onDragEnd,
}: ScoutRowProps) {
  const badges = botBadges(bot);
  const line = botRowLine(bot, { label: homeLabel, offline }, queued);
  return (
    <div
      className="ade-rail-row"
      data-rail-item-id={bot.id}
      data-bot-row-id={bot.id}
      data-selected={selected ? "true" : undefined}
      data-active={active ? "true" : undefined}
      data-needs-you={badges.needsYou ? "true" : undefined}
      data-offline={offline ? "true" : undefined}
      draggable
      onDragStart={(event) => onDragStart(bot.id, event)}
      onDragEnd={onDragEnd}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(bot.id, { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        className="ade-rail-row-main"
        onClick={(event) => onClick(bot.id, event)}
        onMouseDown={(event) => { if (event.shiftKey) event.preventDefault(); }}
        aria-current={active ? "page" : undefined}
      >
        <span className="ade-rail-avatar">
          <BotAvatar look={bot.look} size={26} offline={offline} />
        </span>
        <span className="ade-rail-text">
          <span className="ade-rail-name-line">
            <span className={cn("ade-rail-name", badges.unread && "is-unread")}>{bot.name}</span>
            {pinned ? <PushPin size={10} weight="fill" aria-label="Pinned" className="ade-rail-mark" /> : null}
            {bot.muted ? <BellSlash size={10} aria-label="Muted" className="ade-rail-mark" /> : null}
          </span>
          <span className="ade-rail-line" data-tone={line.tone}>{line.text}</span>
        </span>
        {badges.needsYou ? (
          <span className="ade-rail-dot" data-kind="needs" aria-label="Needs you" />
        ) : badges.unread ? (
          <span className="ade-rail-dot" data-kind="unread" aria-label="Unread" />
        ) : null}
      </button>
      <button
        type="button"
        className={cn("ade-rail-more", menuOpen && "is-open")}
        data-rail-no-drag
        draggable={false}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          onMenu(bot.id, { x: rect.left, y: rect.bottom + 4 });
        }}
        aria-label={`More actions for ${bot.name}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
      >
        <DotsThree size={15} weight="bold" />
      </button>
    </div>
  );
});

type ChatRowProps = {
  session: PersonalChatRow;
  active: boolean;
  selected: boolean;
  pinned: boolean;
  menuOpen: boolean;
  onClick: (id: string, event: ReactMouseEvent) => void;
  onMenu: (id: string, position: { x: number; y: number }) => void;
  onDragStart: (id: string, event: ReactDragEvent) => void;
  onDragEnd: () => void;
};

const ChatRow = memo(function ChatRow({
  session,
  active,
  selected,
  pinned,
  menuOpen,
  onClick,
  onMenu,
  onDragStart,
  onDragEnd,
}: ChatRowProps) {
  const streaming = session.status === "active";
  const dotColor = providerChatAccent(session.provider) ?? "var(--color-accent)";
  const status = sessionRowStatus(session);
  return (
    <div
      className="ade-rail-row"
      data-rail-item-id={session.rowId}
      data-chat-row-id={session.rowId}
      data-selected={selected ? "true" : undefined}
      data-active={active ? "true" : undefined}
      data-needs-you={session.attentionRequestedAt ? "true" : undefined}
      draggable
      onDragStart={(event) => onDragStart(session.rowId, event)}
      onDragEnd={onDragEnd}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(session.rowId, { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        className="ade-rail-row-main"
        onClick={(event) => onClick(session.rowId, event)}
        onMouseDown={(event) => { if (event.shiftKey) event.preventDefault(); }}
        aria-current={active ? "page" : undefined}
      >
        <span className="ade-rail-avatar relative">
          <ToolLogo toolType={providerToolType(session.provider)} size={18} />
          {streaming ? (
            <span aria-hidden className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border border-bg" style={{ background: dotColor, boxShadow: `0 0 6px ${dotColor}` }} />
          ) : null}
        </span>
        <span className="ade-rail-text">
          <span className="ade-rail-name-line">
            <span className="ade-rail-name">{sessionTitle(session)}</span>
            {pinned ? <PushPin size={10} weight="fill" aria-label="Pinned" className="ade-rail-mark" /> : null}
          </span>
          <span className="ade-rail-line ade-rail-line--chat">
            {status ? <span className={cn("shrink-0 font-medium", STATUS_TONE_CLASS[status.tone])}>{status.label}</span> : null}
            {session.machineName ? (
              <span className="ade-rail-machine" title={`On ${session.machineName}`}>
                <Desktop size={9} aria-hidden />
                <span className="max-w-[76px] truncate">{session.machineName}</span>
              </span>
            ) : null}
            <span className="min-w-0 truncate">{sessionRowDetail(session)}</span>
          </span>
        </span>
        <span className="ade-rail-time">{relativeTime(session.lastActivityAt)}</span>
      </button>
      <button
        type="button"
        className={cn("ade-rail-more", menuOpen && "is-open")}
        data-rail-no-drag
        draggable={false}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          onMenu(session.rowId, { x: rect.left, y: rect.bottom + 4 });
        }}
        aria-label={`More actions for ${sessionTitle(session)}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
      >
        <DotsThree size={15} weight="bold" />
      </button>
    </div>
  );
});

/* ── The rail ── */

export type ProjectlessSidebarProps = {
  standalone: boolean;
  unreadMachines: readonly UnreadMachine[];
  onRetryMachines: () => void;
  /** The chats matching the search, in their machine list order. */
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
  onDeleteChats: (rowIds: string[]) => Promise<string[] | void> | void;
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
  const scouts = useMemo(
    () => (hasScouts ? [...byId.values()].filter((bot) => botMatchesQuery(bot, query)) : []),
    [byId, hasScouts, query],
  );
  const scoutItems = useMemo<ScoutItem[]>(
    () => scouts.map((bot) => ({ id: bot.id, kind: "scout", bot })),
    [scouts],
  );
  const chatItems = useMemo<ChatItem[]>(
    () => rows.map((session) => ({ id: session.rowId, kind: "chat", session })),
    [rows],
  );
  const itemById = useMemo(() => {
    const map = new Map<string, RailItem>();
    for (const item of scoutItems) map.set(item.id, item);
    for (const item of chatItems) map.set(item.id, item);
    return map;
  }, [chatItems, scoutItems]);
  const pinToItem = useMemo(() => {
    const map = new Map<string, RailItem>();
    for (const item of scoutItems) map.set(item.bot.id, item);
    for (const item of chatItems) {
      const pin = chatPinIdByRowId.get(item.id);
      if (pin) map.set(pin, item);
    }
    return map;
  }, [chatItems, chatPinIdByRowId, scoutItems]);

  const pinIndex = useMemo(() => new Map(pins.map((id, index) => [id, index] as const)), [pins]);
  const pinnedPinSet = useMemo(() => new Set(pins), [pins]);

  const layout = useMemo((): RailLayout => {
    if (showArchived) {
      const pinnedArchived: { item: RailItem; index: number }[] = [];
      const restArchived: RailItem[] = [];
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
      const expanded = section.group.collapsed !== true;
      for (const item of section.items) push(item, expanded);
    }
    for (const item of restScouts) push(item, true);
    for (const item of restChats) push(item, true);
    return { pinned: pinnedItems, groups: groupList, restScouts, restChats, archived: [], allOrderedIds, rangeOrderedIds };
  }, [chatItems, chatPinIdByRowId, groups, itemById, pinIndex, pinToItem, scoutItems, showArchived]);

  const searching = query.trim().length > 0;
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

  const showError = useCallback((title: string, error: unknown, id?: string) => {
    const message = errorDetail(error);
    showToast({ id, title, message: message || undefined, tone: "error" });
  }, []);

  /* ── Pin / mute / rename / delete ── */

  const pinItems = useCallback(async (items: readonly RailItem[], pinned: boolean) => {
    const ids = items.map((item) => (item.kind === "scout" ? item.bot.id : chatPinIdByRowId.get(item.id) ?? null)).filter((id): id is string => id != null);
    if (ids.length === 0) return;
    try {
      await updateBotPins((current) => (pinned
        ? [...current, ...ids.filter((id) => !current.includes(id))]
        : current.filter((id) => !ids.includes(id))));
    } catch (error) {
      showError(pinned ? "Couldn't pin" : "Couldn't unpin", error);
    }
  }, [chatPinIdByRowId, showError]);

  const unpinIds = useCallback(async (ids: readonly string[]) => {
    if (!ids.some((id) => pins.includes(id))) return;
    await updateBotPins((current) => current.filter((id) => !ids.includes(id)));
  }, [pins]);

  const setScoutsMuted = useCallback(async (scoutsToChange: readonly BotSummary[], muted: boolean) => {
    if (scoutsToChange.length === 0) return;
    const results = await Promise.allSettled(scoutsToChange.map((bot) => writeBotPart({ part: "mute", botId: bot.id, value: muted })));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) showError(muted ? "Couldn't mute" : "Couldn't unmute", failure.reason);
  }, [showError]);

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
    const items = targetIds.map((id) => itemById.get(id)).filter((item): item is RailItem => Boolean(item));
    const scoutItemsToDelete = items.filter((item): item is ScoutItem => item.kind === "scout");
    const chatItemsToDelete = items.filter((item): item is ChatItem => item.kind === "chat");
    if (scoutItemsToDelete.length === 0 && chatItemsToDelete.length === 0) return;
    const copy = deleteConfirmCopy(scoutItemsToDelete.map((item) => item.bot), chatItemsToDelete.map((item) => item.session));
    const confirmed = await confirmDialog({ ...copy, destructive: true });
    if (!confirmed) return;
    const succeeded = new Set<string>();
    let firstError: unknown = null;
    if (chatItemsToDelete.length > 0) {
      try {
        const done = await onDeleteChats(chatItemsToDelete.map((item) => item.session.rowId));
        if (Array.isArray(done)) for (const id of done) succeeded.add(id);
        else for (const item of chatItemsToDelete) succeeded.add(item.id);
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
      const message = errorDetail(firstError);
      const title = failed === 1 ? "Couldn't delete 1 item" : `Couldn't delete ${failed} of ${items.length} items`;
      showError(title, firstError, "rail-delete-failed");
    }
  }, [itemById, onDeleteChats, showError]);

  /* ── Groups ── */

  const promptNewGroup = useCallback(async (itemIds: readonly string[] = []) => {
    setMenu(null);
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
      try {
        await unpinIds(memberIds);
      } catch (error) {
        showError("Couldn't update pins", error);
      }
    } catch (error) {
      showError("Couldn't create group", error);
    }
  }, [itemsForIds, pinIdOfItem, showError, unpinIds]);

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
  }, [showError]);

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
  }, [showError]);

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
  }, [showError]);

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
    try {
      await updateBotGroups((current) => assignBotGroupItems(current, memberIds, groupId));
      try {
        await unpinIds(memberIds);
      } catch (error) {
        showError("Couldn't update pins", error);
      }
    } catch (error) {
      showError("Couldn't move to group", error);
    }
  }, [itemsForIds, pinIdOfItem, showError, unpinIds]);

  const removeItemsFromGroup = useCallback(async (itemIds: readonly string[]) => {
    setMenu(null);
    const memberIds = itemsForIds(itemIds).map(pinIdOfItem).filter((member): member is string => member != null);
    if (memberIds.length === 0) return;
    try {
      await updateBotGroups((current) => removeBotGroupItems(current, memberIds));
    } catch (error) {
      showError("Couldn't remove from group", error);
    }
  }, [itemsForIds, pinIdOfItem, showError]);

  const moveItemsToRest = useCallback(async (itemIds: readonly string[]) => {
    const items = itemsForIds(itemIds);
    const memberIds = items.map(pinIdOfItem).filter((member): member is string => member != null);
    if (memberIds.length === 0) return;
    try {
      await updateBotGroups((current) => removeBotGroupItems(current, memberIds));
      try {
        await unpinIds(memberIds);
      } catch (error) {
        showError("Couldn't update pins", error);
      }
    } catch (error) {
      showError("Couldn't move items", error);
    }
  }, [itemsForIds, pinIdOfItem, showError, unpinIds]);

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

  /* ── Menu entries ── */

  const buildMoveToGroupEntries = (targetIds: readonly string[]): ContextMenuEntry[] => {
    const items = itemsForIds(targetIds);
    const memberIds = items.map(pinIdOfItem).filter((member): member is string => member != null);
    if (memberIds.length === 0) return [];
    const entries: ContextMenuEntry[] = groups.map((group) => {
      const inGroup = memberIds.every((id) => group.members.includes(id));
      return {
        kind: "item",
        key: `group:${group.id}`,
        label: group.name,
        icon: inGroup ? CheckCircle : FolderSimple,
        title: inGroup ? "Remove from group" : `Move to ${group.name}`,
        onSelect: () => {
          if (inGroup) void removeItemsFromGroup(targetIds);
          else void moveItemsToGroup(targetIds, group.id);
        },
      };
    });
    if (entries.length > 0) entries.push({ kind: "separator", key: "group-sep" });
    entries.push({
      kind: "item",
      key: "group-new",
      label: "New group…",
      icon: Plus,
      onSelect: () => void promptNewGroup(targetIds),
    });
    const inAnyGroup = groups.some((group) => memberIds.some((id) => group.members.includes(id)));
    if (inAnyGroup) {
      entries.push({
        kind: "item",
        key: "group-remove",
        label: "Remove from group",
        icon: X,
        onSelect: () => void removeItemsFromGroup(targetIds),
      });
    }
    return entries;
  };

  const buildMenuEntries = (state: RowMenuState): ContextMenuEntry[] => {
    if (state.kind === "group") {
      const group = groups.find((entry) => entry.id === state.groupId);
      if (!group) return [];
      const index = groups.findIndex((entry) => entry.id === group.id);
      return [
        { kind: "item", key: "rename", label: "Rename", icon: PencilSimple, onSelect: () => void promptRenameGroup(group) },
        { kind: "item", key: "up", label: "Move up", icon: Stack, disabled: index <= 0, onSelect: () => shiftGroup(group, -1) },
        { kind: "item", key: "down", label: "Move down", icon: Stack, disabled: index < 0 || index >= groups.length - 1, onSelect: () => shiftGroup(group, 1) },
        { kind: "separator", key: "sep" },
        { kind: "item", key: "delete", label: "Delete group", icon: Trash, danger: true, onSelect: () => void removeGroup(group) },
      ];
    }
    if (state.kind === "move") {
      return buildMoveToGroupEntries(state.targetIds);
    }
    const items = itemsForIds(state.targetIds);
    if (items.length === 0) return [];
    const targetScouts = items.filter((item): item is ScoutItem => item.kind === "scout").map((item) => item.bot);
    const targetChats = items.filter((item): item is ChatItem => item.kind === "chat").map((item) => item.session);
    const single = items.length === 1 ? items[0]! : null;
    const total = items.length;
    const entries: ContextMenuEntry[] = [];
    if (total > 1) entries.push({ kind: "label", key: "count", label: `${total} selected` });

    const pinnable = items
      .map((item) => ({ item, pinId: pinIdOfItem(item) }))
      .filter((entry): entry is { item: RailItem; pinId: string } => entry.pinId != null);
    if (pinnable.length > 0) {
      const unpinned = pinnable.filter((entry) => !pinnedPinSet.has(entry.pinId));
      if (unpinned.length === 0) {
        entries.push({
          kind: "item",
          key: "unpin",
          label: "Unpin",
          icon: PushPinSlash,
          onSelect: () => void pinItems(pinnable.map((entry) => entry.item), false),
        });
      } else {
        entries.push({
          kind: "item",
          key: "pin",
          label: "Pin",
          icon: PushPin,
          hint: unpinned.length < total ? `${unpinned.length} of ${total}` : undefined,
          onSelect: () => void pinItems(unpinned.map((entry) => entry.item), true),
        });
      }
    }

    if (single?.kind === "scout") {
      entries.push({ kind: "item", key: "rename", label: "Rename", icon: PencilSimple, onSelect: () => void promptRenameScout(single.bot) });
    } else if (single?.kind === "chat") {
      entries.push({ kind: "item", key: "rename", label: "Rename", icon: PencilSimple, onSelect: () => void promptRenameChat(single.session) });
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
            onSelect: () => void setScoutsMuted(targetScouts.filter((bot) => bot.muted), false),
          }
        : {
            kind: "item",
            key: "mute",
            label: "Mute",
            icon: BellSlash,
            hint: unmuted.length < targetScouts.length ? `${unmuted.length} of ${targetScouts.length}` : undefined,
            onSelect: () => void setScoutsMuted(unmuted, true),
          });
    }

    const moveEntries = buildMoveToGroupEntries(state.targetIds);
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

    if (single?.kind === "scout") {
      const unread = botBadges(single.bot).unread;
      entries.push({
        kind: "item",
        key: "mark-read",
        label: "Mark read",
        icon: CheckCircle,
        disabled: !unread,
        title: unread ? undefined : "Already read",
        onSelect: () => markBotRead(single.bot.id),
      });
      entries.push({
        kind: "item",
        key: "settings",
        label: "Open settings",
        icon: GearSix,
        onSelect: () => {
          if (railScouts) railScouts.onOpenSettings(single.bot.id);
        },
      });
    }

    if (single?.kind === "chat") {
      const session = single.session;
      if (onMakeScoutChat && !session.archivedAt) {
        entries.push({
          kind: "item",
          key: "make-scout",
          label: `Make this a ${BRAND.BOT_NOUN}`,
          icon: BotsFrontFaceIcon,
          title: "The chat and its history become a scout's chat, living on its computer",
          onSelect: () => onMakeScoutChat(session),
        });
      }
      if (session.status === "active") {
        entries.push({
          kind: "item",
          key: "stop",
          label: "Stop",
          icon: Stop,
          title: "Stop the turn in progress",
          onSelect: () => onStopChats([session.rowId]),
        });
      }
      if (onOpenInBrowserTab && browserAvailable && (boundMachineId == null || session.machineId === boundMachineId)) {
        entries.push({
          kind: "item",
          key: "browser-tab",
          label: "Open in the Browser tab",
          icon: AppWindow,
          onSelect: () => onOpenInBrowserTab(session.rowId),
        });
      }
    }

    if (targetChats.length > 0) {
      entries.push({
        kind: "item",
        key: "copy-id",
        label: targetChats.length > 1 || total === 1 ? "Copy chat ID" : "Copy chat IDs",
        icon: Copy,
        onSelect: () => copyToClipboard(targetChats.map((session) => session.sessionId).join("\n"), targetChats.length > 1 ? "chat IDs" : "chat ID"),
      });
    }

    if (total > 1) {
      entries.push({ kind: "item", key: "clear", label: "Clear selection", icon: X, onSelect: clearSelection });
    }

    if (targetChats.length > 0) {
      entries.push({ kind: "separator", key: "archive-sep" });
      const liveChats = targetChats.filter((session) => !session.archivedAt);
      const archivedChats = targetChats.filter((session) => session.archivedAt);
      if (liveChats.length > 0 && !showArchived) {
        entries.push({
          kind: "item",
          key: "archive",
          label: `Archive${liveChats.length > 1 ? ` ${liveChats.length}` : ""}`,
          icon: Archive,
          hint: liveChats.length < targetChats.length ? `${liveChats.length} of ${targetChats.length}` : undefined,
          onSelect: () => void onArchiveChats(liveChats.map((session) => session.rowId), false),
        });
      }
      if (archivedChats.length > 0) {
        entries.push({
          kind: "item",
          key: "unarchive",
          label: "Unarchive",
          icon: ArrowCounterClockwise,
          onSelect: () => void onArchiveChats(archivedChats.map((session) => session.rowId), true),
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
      onSelect: () => void deleteItems(state.targetIds),
    });
    return entries;
  };

  const menuEntries = menu ? buildMenuEntries(menu) : [];
  const menuLabel = !menu
    ? "Actions"
    : menu.kind === "group"
      ? "Group actions"
      : menu.kind === "move"
        ? "Move to group"
        : menu.targetIds.length > 1
          ? `${menu.targetIds.length} selected`
          : "Item actions";
  const menuTestId = !menu ? undefined : menu.kind === "group" ? "rail-group-menu" : menu.kind === "move" ? "rail-move-menu" : "rail-row-menu";

  /* ── Toolbar ── */

  const toolbarScouts = selectedItems.filter((item): item is ScoutItem => item.kind === "scout").map((item) => item.bot);
  const toolbarPinnable = selectedItems.filter((item) => pinIdOfItem(item) != null);
  const toolbarUnpinned = toolbarPinnable.filter((item) => !pinnedPinSet.has(pinIdOfItem(item)!));
  const toolbarUnmuted = toolbarScouts.filter((bot) => !bot.muted);
  const toolbarHasGroupable = toolbarPinnable.length > 0;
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
      {toolbarHasGroupable ? (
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

  const searchingEmpty = searching;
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
        queued={isBotSendQueued(item.id)}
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
    const collapsed = group.collapsed === true;
    const groupDrop = cardDropProps({ kind: "group", id: group.id });
    return (
      <section
        key={group.id}
        className="kit-card ade-rail-card ade-rail-group"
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
            <span className="kit-card-head-count">{items.length}</span>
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
          <div className="ade-rail-card-body kit-card-body" data-flush="true">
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
      "ade-rail ade-chat-scene-plane relative w-[292px] shrink-0 border-r border-fg/[0.06] bg-black/[0.12]",
      PERSONAL_RAIL_DRAWER_CLASS,
      "max-md:w-[min(88vw,320px)]",
      !mobileListOpen && "max-md:hidden",
    )}>
      <div aria-hidden className="pointer-events-none absolute inset-0 hidden max-md:block" style={{ background: "var(--color-bg)" }} />
      <div className="relative z-10 flex h-full min-h-0 flex-col">
        <div className="ade-rail-head">
          {standalone ? (
            <button type="button" onClick={onBack} className={RAIL_ICON_BUTTON} aria-label="Back to home">
              <House size={15} />
            </button>
          ) : null}
          <div className="relative min-w-0 flex-1">
            <MagnifyingGlass size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-fg/55" />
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
            <section className="kit-card ade-rail-card" aria-label="Archived chats">
              <div className="ade-rail-card-head">
                <span className="ade-rail-card-title">Archived chats</span>
                <span className="kit-card-head-count">{layout.archived.length}</span>
              </div>
              <div className="ade-rail-card-body kit-card-body" data-flush="true">
                {layout.archived.length > 0 ? layout.archived.map(renderItem) : chatsEmpty}
              </div>
            </section>
          ) : (
            <>
              {layout.pinned.length > 0 ? (
                <section
                  className="kit-card ade-rail-card"
                  aria-label="Pinned"
                  data-rail-section="pinned"
                  {...cardDropProps({ kind: "pinned" })}
                >
                  <div className="ade-rail-card-head">
                    <PushPin size={12} weight="fill" aria-hidden className="ade-rail-card-icon" />
                    <span className="ade-rail-card-title">Pinned</span>
                    <span className="kit-card-head-count">{layout.pinned.length}</span>
                  </div>
                  <div className="ade-rail-card-body kit-card-body" data-flush="true">
                    {layout.pinned.map(renderItem)}
                  </div>
                </section>
              ) : null}
              {shownGroups.map(renderGroupCard)}
              {railScouts && (layout.restScouts.length > 0 || scouts.length === 0) ? (
                <section
                  className="kit-card ade-rail-card"
                  aria-label={BRAND.BOTS_TAB_LABEL}
                  data-rail-section="scouts"
                  {...cardDropProps({ kind: "rest" })}
                >
                  <div className="ade-rail-card-head">
                    <span className="ade-rail-card-title">{BRAND.BOTS_TAB_LABEL}</span>
                    <span className="kit-card-head-count">{layout.restScouts.length}</span>
                  </div>
                  <div className="ade-rail-card-body kit-card-body" data-flush="true">
                    {layout.restScouts.length > 0 ? layout.restScouts.map(renderItem) : scoutsEmptyLine}
                  </div>
                </section>
              ) : null}
              {(layout.restChats.length > 0 || rows.length === 0 || (searchingEmpty && layout.pinned.length === 0 && shownGroups.length === 0)) ? (
                <section
                  className="kit-card ade-rail-card"
                  aria-label="Chats"
                  data-rail-section="chats"
                  {...cardDropProps({ kind: "rest" })}
                >
                  <div className="ade-rail-card-head">
                    <span className="ade-rail-card-title">Chats</span>
                    <span className="kit-card-head-count">{layout.restChats.length}</span>
                  </div>
                  <div className="ade-rail-card-body kit-card-body" data-flush="true">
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
