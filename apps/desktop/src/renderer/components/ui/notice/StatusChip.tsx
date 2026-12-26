import { createContext, useContext, useEffect, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { X } from "@phosphor-icons/react";
import { chipHideKey, clearBannerDismissal, useBannerDismissals } from "../../../lib/bannerDismiss";
import { cn } from "../cn";
import { HelpHint } from "../HelpHint";
import { PaneTooltip } from "../PaneTooltip";
import { NoticePopover } from "./NoticePopover";
import { noticeTone, type NoticeTone } from "./noticeTones";

/** The chat whose row this is: a chip hidden with `hide` is hidden for that chat. */
const StatusStripChat = createContext<string | null>(null);

/**
 * One row of small status chips on a composer's top edge (a chat is settled, a
 * lane is on another branch). Chips sit side by side and the row scrolls
 * sideways when it runs out of width, so status never stacks over the thread.
 * Renders nothing visible when every child renders nothing.
 */
export function StatusStrip({ children, className, chatId = null }: {
  children: ReactNode;
  className?: string;
  /** The open chat, so its chips can be hidden. */
  chatId?: string | null;
}) {
  return (
    <StatusStripChat.Provider value={chatId}>
    <div
      data-testid="chat-composer-status-strip"
      data-status-strip=""
      className={cn(
        "flex min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto px-1 pb-1.5 [scrollbar-width:none] empty:hidden [&::-webkit-scrollbar]:hidden",
        className,
      )}
    >
      {children}
    </div>
    </StatusStripChat.Provider>
  );
}

/**
 * Forget that this chat's chip `id` was hidden, once what it said is over
 * (`gone`), so the same thing happening again shows. Pass `gone` only when the
 * state is known: a state not read yet is not over.
 */
export function useChipHideReset(id: string, gone: boolean): void {
  const chatId = useContext(StatusStripChat);
  useEffect(() => {
    if (chatId && gone) clearBannerDismissal(chipHideKey(chatId, id));
  }, [chatId, gone, id]);
}

export type StatusChipAction = {
  label: string;
  onClick?: () => void;
  /** Opens this card from the action instead. */
  popover?: Omit<ComponentProps<typeof NoticePopover>, "trigger">;
  disabled?: boolean;
  title?: string;
  testId?: string;
};

/**
 * A 22px status chip: tone icon, a short label, an optional detail, at most a
 * couple of text actions, and an X that hides it. The explanation belongs in
 * `tooltip`, not in the chip. Colours come from the shared notice tones.
 *
 * Give `hide` to a chip that only informs. A chip the person must act on, or
 * that shows something running, has none. `onDismiss` is for a chip whose
 * hiding follows its own rule.
 */
export function StatusChip({
  tone,
  icon,
  label,
  detail,
  detailMono = false,
  tooltip,
  actions = [],
  help,
  hide,
  onDismiss,
  hideTooltip = "Hide",
  testId,
  dataAttributes,
}: {
  tone: NoticeTone;
  icon: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
  /** Draw the detail in mono (a branch name). */
  detailMono?: boolean;
  tooltip?: string;
  actions?: StatusChipAction[];
  /** A small "?" after the actions whose hover explains what they do. */
  help?: string;
  /**
   * An X that hides the chip for this chat (`StatusStrip`'s `chatId`) while it
   * says the same thing. `content` is what it says; a change shows it again.
   */
  hide?: { id: string; content: string };
  onDismiss?: () => void;
  /** The X's hover, when "Hide" leaves out something the person needs. */
  hideTooltip?: string;
  testId?: string;
  dataAttributes?: Record<`data-${string}`, string>;
}) {
  const chatId = useContext(StatusStripChat);
  const hidden = useBannerDismissals();
  const hideKey = hide && chatId ? chipHideKey(chatId, hide.id) : null;
  if (hide && hideKey && hidden.isDismissed(hideKey, hide.content)) return null;
  const onHide = onDismiss ?? (hide && hideKey ? () => hidden.dismiss(hideKey, hide.content) : undefined);
  const tokens = noticeTone(tone);
  const style: CSSProperties & Record<"--status-chip-fill" | "--status-chip-hover", string> = {
    borderColor: tokens.edge,
    "--status-chip-fill": tone === "neutral" || tone === "success" ? "rgb(255 255 255 / 0.03)" : tokens.soft,
    "--status-chip-hover": tokens.softHover,
  };
  return (
    <div
      data-testid={testId}
      data-notice-tone={tone}
      // A host that floats chips over content backs them with an opaque plate
      // under `--status-chip-fill` (index.css, composer overlay).
      data-overlay-plate=""
      {...dataAttributes}
      role="status"
      aria-label={tooltip}
      title={tooltip}
      style={style}
      className={cn("group/chip pointer-events-auto inline-flex h-[22px] max-w-full shrink-0 items-center gap-1.5 rounded-full border bg-[var(--status-chip-fill)] pl-2 font-sans text-[length:calc(var(--chat-font-size)*10.5/14)] text-fg/60", actions.length > 0 || help || onHide ? "pr-1" : "pr-2")}
    >
      <span className="inline-flex shrink-0" style={{ color: tokens.color }} aria-hidden>{icon}</span>
      <span className="shrink-0 font-medium" style={{ color: tokens.text }}>{label}</span>
      {detail != null ? (
        <span className={cn("min-w-0 truncate", detailMono ? "font-mono text-fg/80" : "text-fg/45")}>{detail}</span>
      ) : null}
      {actions.map((action) => {
        const button = (
        <button
          key={action.label}
          type="button"
          data-testid={action.testId}
          title={action.title}
          disabled={action.disabled}
          onClick={action.onClick}
          className="inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 font-medium text-fg/70 transition-colors hover:bg-[var(--status-chip-hover)] hover:text-fg focus-visible:bg-[var(--status-chip-hover)] focus-visible:text-fg focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
        >
          {action.label}
        </button>
        );
        return action.popover ? <NoticePopover key={action.label} {...action.popover} trigger={button} /> : button;
      })}
      {help ? (
        // A native `title` showed nothing in the composer's status row.
        <HelpHint
          text={help}
          side="top"
          triggerClassName={(open) => cn(
            "grid h-[16px] w-[16px] shrink-0 cursor-help place-items-center rounded-full text-[9px] font-semibold leading-none shadow-[inset_0_0_0_1px_currentColor] transition-colors hover:text-fg/80 focus-visible:text-fg/80 focus-visible:outline-none",
            open ? "text-fg/80" : "text-fg/45",
          )}
          tooltipClassName="w-[260px] rounded-lg border border-[var(--color-border)] bg-[var(--color-popup-bg,var(--color-card))] px-2.5 py-2 font-sans text-[11px] leading-[1.5] text-fg/75 shadow-[0_8px_24px_rgba(0,0,0,0.32)]"
        />
      ) : null}
      {onHide ? (
        <PaneTooltip label={hideTooltip} side="top" className="shrink-0">
          <button
            type="button"
            aria-label="Hide"
            // Keeps the chip's own native hover off the X.
            title=""
            onClick={onHide}
            className="grid h-[18px] w-[18px] place-items-center rounded-full text-fg/35 transition-colors group-hover/chip:text-fg/55 hover:bg-[var(--status-chip-hover)] hover:text-fg/90 focus-visible:bg-[var(--status-chip-hover)] focus-visible:text-fg/90 focus-visible:outline-none [@media(hover:none)]:w-[26px] [@media(hover:none)]:text-fg/60"
          >
            <X size={10} weight="bold" aria-hidden />
          </button>
        </PaneTooltip>
      ) : null}
    </div>
  );
}

