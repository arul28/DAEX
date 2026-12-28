import type { ComponentType, ReactNode } from "react";
import { Dialog, type DialogAction } from "../ui/dialog";
import type { NoticeTone } from "../ui/notice/noticeTones";

export function LaneDialogShell({
  open,
  onOpenChange,
  title,
  titleContent,
  description,
  headerExtra,
  icon: Icon,
  tone,
  width,
  height,
  busy = false,
  onCloseAutoFocus,
  children,
  footer,
  footerStart,
  actions,
  scrollBody = true,
  bodyPadding = true,
  preventAutoFocus = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** Replaces the default title text while keeping `title` for the accessible name. */
  titleContent?: ReactNode;
  description?: string;
  headerExtra?: ReactNode;
  icon?: ComponentType<{ size?: number | string; className?: string }>;
  tone?: NoticeTone;
  width?: number | string;
  height?: number | string;
  busy?: boolean;
  onCloseAutoFocus?: (event: Event) => void;
  children: ReactNode;
  footer?: ReactNode;
  footerStart?: ReactNode;
  actions?: DialogAction[];
  /**
   * When false, the body does not scroll — the child owns the only scrollport.
   * Default stays auto so existing dialogs keep their current layout.
   */
  scrollBody?: boolean;
  /** When false, the child draws edge to edge and owns its own padding. */
  bodyPadding?: boolean;
  /** Focus the panel, not its first control (e.g. an icon button that would show a focus ring). */
  preventAutoFocus?: boolean;
}) {
  // Parked behind another project, the Lanes page keeps the dialog's state;
  // `Dialog` hides it until the page shows again.
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!busy || next) onOpenChange(next); }}
      title={title}
      titleContent={titleContent}
      description={description}
      headerExtra={headerExtra}
      icon={Icon ? <Icon size={16} /> : undefined}
      tone={tone}
      width={width ?? "min(720px, calc(100vw - 1rem))"}
      height={height}
      maxHeight="min(92dvh, calc(100vh - 1rem))"
      scrollBody={scrollBody}
      bodyPadding={bodyPadding}
      dismissible={!busy}
      footer={footer}
      footerStart={footerStart}
      actions={actions}
      onCloseAutoFocus={onCloseAutoFocus}
      preventAutoFocus={preventAutoFocus}
    >
      {children}
    </Dialog>
  );
}
