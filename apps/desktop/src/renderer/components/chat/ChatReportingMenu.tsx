import { BotAvatar, type BotAvatarLook } from "../bots/avatar/BotAvatar";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowBendDownRight, ArrowBendUpLeft, CaretDown, HandPalm } from "@phosphor-icons/react";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from "../ui/paneMenuTokens";

export function ReportingParentIcon({ look }: { look?: BotAvatarLook }) {
  return look
    ? <BotAvatar look={look} size={16} className="shrink-0" />
    : <ArrowBendUpLeft size={12} weight="bold" aria-hidden className="shrink-0" />;
}

/** Keep the parent link one click away, even after the takeover prompt is gone. */
export function ChatReportingMenu({
  parentName, parentLook, chatName, reporting, label, title, onOpen, onChange, handBackBlocked,
}: {
  parentName: string;
  parentLook?: BotAvatarLook;
  chatName: string;
  reporting: boolean;
  label: string;
  title: string;
  onOpen: (() => void) | null;
  onChange: () => void;
  handBackBlocked?: string | null;
}) {
  return (
    <div className="inline-flex min-w-0 max-w-[260px] items-stretch rounded-md border border-fg/[0.08] bg-fg/[0.03] font-sans text-[11px] font-medium text-fg/75">
      <button
        type="button"
        data-testid="chat-header-reporting-to"
        className="inline-flex min-w-0 items-center gap-1.5 rounded-l-md px-2 py-1 enabled:hover:bg-fg/[0.06] enabled:hover:text-fg disabled:text-fg/35"
        onClick={onOpen ?? undefined}
        disabled={!onOpen}
        title={title}
      >
        <ReportingParentIcon look={parentLook} />
        <span className="truncate">{label}</span>
      </button>
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger
          aria-label="Manage reporting"
          title="Manage reporting"
          className="shrink-0 rounded-r-md border-l border-fg/[0.08] px-1.5 hover:bg-fg/[0.06] data-[state=open]:bg-fg/[0.08]"
        >
          <CaretDown size={11} weight="bold" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="end" sideOffset={6} collisionPadding={8} className={MENU_CONTENT_CLASS}>
            <DropdownMenu.Label className="px-2 pt-2 pb-1">
              <div className="truncate font-medium" title={parentName}>{parentName}</div>
              <div className="mt-1 flex items-center gap-1.5">
                <ArrowBendDownRight className="shrink-0 text-muted-fg" size={14} />
                <span className="truncate font-medium text-fg" title={chatName}>{chatName}</span>
                <span className="ml-auto shrink-0 text-[10px] text-muted-fg">This chat</span>
              </div>
              <div className="mt-2 text-[11px] text-muted-fg">
                {!onOpen ? title : reporting ? "Sharing updates with the parent chat" : "You're in charge. Reporting is off."}
              </div>
            </DropdownMenu.Label>
            <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} />
            <DropdownMenu.Item className={MENU_ITEM_CLASS} disabled={!reporting && (!onOpen || Boolean(handBackBlocked))} onSelect={onChange}>
              {reporting ? <HandPalm className="shrink-0" size={14} /> : <ArrowBendUpLeft className="shrink-0" size={14} />}
              <span className="truncate">{reporting ? "Take over" : handBackBlocked ?? `Hand back to ${parentName}`}</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}
