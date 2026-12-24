import { memo, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  BellSlash,
  ChatCircle,
  CheckCircle,
  Desktop,
  DotsThree,
  FolderSimple,
  Plus,
  PushPin,
} from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { botBadges } from "../../../shared/botRegistry";
import type { BotSummary } from "../../../shared/types/bots";
import type { SessionStatusTone } from "../../../shared/sessionStatusPresentation";
import { botActivityLine } from "../../state/botsStore";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import { providerChatAccent } from "../chat/chatSurfaceTheme";
import { cn } from "../ui/cn";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "../ui/paneMenuTokens";
import { ToolLogo } from "../terminals/ToolLogos";
import type { PersonalChatRow } from "./personalChatMachines";
import { providerToolType, relativeTime, sessionRowDetail, sessionRowStatus, sessionTitle } from "./sessionHelpers";

export const RAIL_ICON_BUTTON = "kit-icon-btn !h-7 !w-7 shrink-0";

/** Status word colours: blue is work, amber is your move, red is broken. */
const STATUS_TONE_CLASS: Record<SessionStatusTone, string> = {
  blue: "text-sky-300/80",
  violet: "text-violet-300/80",
  amber: "text-amber-300/90",
  emerald: "text-emerald-300/80",
  red: "text-rose-300/85",
  neutral: "text-muted-fg/55",
};

type BotRowLine = { text: string; tone: "warn" | "live" | "muted" | "plain" };

/** The one line under a scout's name. Never "asleep" or "offline" for a cloud home. */
function botRowLine(bot: BotSummary, home: { label: string; offline: boolean; awake: boolean }, queued: boolean, startFailed: boolean): BotRowLine {
  if (bot.status?.needsYou) return { text: "Needs you", tone: "warn" };
  if (home.offline) return { text: home.awake ? "Not connected" : "Machine offline", tone: "muted" };
  if (startFailed) return { text: "Didn't start", tone: "warn" };
  if (queued) return { text: bot.home?.kind === "cloud" && !bot.home.machineKey ? "Starting" : "Waking", tone: "live" };
  if (bot.status?.working) return { text: botActivityLine(bot.status) ?? "Working", tone: "live" };
  return { text: home.label, tone: "plain" };
}

/** The rail's one way to start something: a new scout, chat or group. */
export function NewMenu({ onNewBot, onNewChat, onNewGroup }: { onNewBot: () => void; onNewChat: () => void; onNewGroup: () => void }) {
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

type ScoutRowProps = {
  bot: BotSummary;
  active: boolean;
  selected: boolean;
  pinned: boolean;
  homeLabel: string;
  offline: boolean;
  /** Offline here, but the computer is on: only not connected. */
  awake: boolean;
  queued: boolean;
  /** Its cloud computer did not start; the page has Retry. */
  startFailed: boolean;
  menuOpen: boolean;
  onClick: (id: string, event: ReactMouseEvent) => void;
  onMenu: (id: string, position: { x: number; y: number }) => void;
  onDragStart: (id: string, event: ReactDragEvent) => void;
  onDragEnd: () => void;
};

export const ScoutRow = memo(function ScoutRow({
  bot,
  active,
  selected,
  pinned,
  homeLabel,
  offline,
  awake,
  queued,
  startFailed,
  menuOpen,
  onClick,
  onMenu,
  onDragStart,
  onDragEnd,
}: ScoutRowProps) {
  const badges = botBadges(bot);
  const line = botRowLine(bot, { label: homeLabel, offline, awake }, queued, startFailed);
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
            {selected ? <CheckCircle size={12} weight="fill" className="ade-rail-selected-mark" aria-label="Selected" /> : null}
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

export const ChatRow = memo(function ChatRow({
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
            {selected ? <CheckCircle size={12} weight="fill" className="ade-rail-selected-mark" aria-label="Selected" /> : null}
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
