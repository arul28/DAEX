import { CaretRight, ChatsCircle, CircleNotch } from "@phosphor-icons/react";
import { sideChatMenuStatus } from "../../../shared/sideChat";
import { cn } from "../ui/cn";
import { WORK_HEADER_ICON_BUTTON_CLASS } from "../work/WorkHeaderPaneToggles";
import { SIDE_CHAT_TOOL_COLOR } from "../terminals/workTools";
import { ChatActionsFooterRow } from "./ChatActionsDrawerPanel";
import { useSideChatStatus, useSideChatView, type SideChatRowStatus } from "./sideChatState";

/** One sentence, everywhere the mark appears. */
export const SIDE_CHAT_PRESENCE_LABEL = "Has a side chat";
const SIDE_CHAT_ANSWERING_LABEL = "Side chat is answering";

/** The side-chat glyph, or a spinner of the same size while it answers. */
function SideChatGlyph({ answering, size }: { answering: boolean; size: number }) {
  return answering
    ? <CircleNotch size={size} weight="bold" className="animate-spin motion-reduce:animate-none" aria-hidden />
    : <ChatsCircle size={size} weight="bold" aria-hidden />;
}

/**
 * A small mark beside a chat that has a side chat (`/side`), in the same
 * family as the live-browser globe. Renders nothing otherwise, so callers can
 * place it unconditionally.
 */
export function SideChatBadge({
  mainSessionId,
  rowSideChatSessionId,
  rowStatus,
  size = 12,
  className,
}: {
  mainSessionId: string | null | undefined;
  rowSideChatSessionId: string | null | undefined;
  rowStatus?: SideChatRowStatus | null;
  size?: number;
  className?: string;
}) {
  const view = useSideChatView(mainSessionId, rowSideChatSessionId);
  const { answering } = useSideChatStatus(mainSessionId, rowStatus);
  if (view.kind === "none") return null;
  const label = answering ? SIDE_CHAT_ANSWERING_LABEL : SIDE_CHAT_PRESENCE_LABEL;
  return (
    <span
      data-testid="side-chat-presence"
      role="img"
      title={label}
      aria-label={label}
      className={cn("inline-flex shrink-0 items-center justify-center", className)}
      style={{ color: SIDE_CHAT_TOOL_COLOR }}
    >
      <SideChatGlyph answering={answering} size={size} />
    </span>
  );
}

/** The same mark as a chat-header control that opens the Side chat tool. */
export function SideChatHeaderButton({
  mainSessionId,
  rowSideChatSessionId,
  rowStatus,
  onClick,
}: {
  mainSessionId: string | null | undefined;
  rowSideChatSessionId: string | null | undefined;
  rowStatus?: SideChatRowStatus | null;
  onClick: () => void;
}) {
  const view = useSideChatView(mainSessionId, rowSideChatSessionId);
  const { answering } = useSideChatStatus(mainSessionId, rowStatus);
  if (view.kind === "none") return null;
  return (
    <button
      type="button"
      data-testid="side-chat-presence"
      className={WORK_HEADER_ICON_BUTTON_CLASS}
      title={answering ? SIDE_CHAT_ANSWERING_LABEL : SIDE_CHAT_PRESENCE_LABEL}
      aria-label="Open side chat"
      onClick={onClick}
    >
      <span className="inline-flex" style={answering ? { color: SIDE_CHAT_TOOL_COLOR } : undefined}>
        <SideChatGlyph answering={answering} size={16} />
      </span>
    </button>
  );
}

/**
 * The chat actions drawer's Side chat row, pinned above its footer. Before a
 * side chat exists it offers one; after, it says whether it is answering and
 * how far behind the main chat it is.
 */
export function SideChatDrawerRow({
  mainSessionId,
  rowSideChatSessionId,
  rowStatus,
  onOpen,
}: {
  mainSessionId: string;
  rowSideChatSessionId: string | null | undefined;
  rowStatus?: SideChatRowStatus | null;
  onOpen: () => void;
}) {
  const view = useSideChatView(mainSessionId, rowSideChatSessionId);
  const { answering, turnsBehind } = useSideChatStatus(mainSessionId, rowStatus);
  const exists = view.kind !== "none";
  let status = sideChatMenuStatus({ exists, answering, turnsBehind });
  if (view.kind === "starting") status = view.error ? "Couldn't open" : "Opening…";
  return (
    <ChatActionsFooterRow
      onClick={onOpen}
      testId="side-chat-drawer-row"
      title={exists
        ? "Open the side chat: a read-only helper that knows this conversation."
        : "Open a side chat: a read-only helper that knows this conversation. Same as /side."}
      icon={(
        <span className="inline-flex shrink-0" style={{ color: SIDE_CHAT_TOOL_COLOR }}>
          <SideChatGlyph answering={exists && answering} size={12} />
        </span>
      )}
      label="Side chat"
      status={status}
      trailing={<CaretRight size={10} weight="bold" className="shrink-0 text-fg/30 group-hover:text-fg/60" aria-hidden />}
    />
  );
}
