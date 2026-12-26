import { useId, useState } from "react";
import { CaretDown, CaretLeft, CaretRight, Warning } from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import { hasHiddenApprovalChars } from "../../../shared/approvalText";
import { redactCommandLine } from "../../../shared/secretRedaction";
import { cn } from "../ui/cn";
import { approvalRequestDetail } from "./approvalRequestDetail";

export type PendingInputStackEntry = {
  itemId: string;
  request: PendingInputRequest;
};

/** Who asks: the subagent's name, or the chat's own agent. */
export function pendingInputAskerName(request: PendingInputRequest): string {
  return request.subagent?.name ?? "Main agent";
}

function pendingInputProse(request: PendingInputRequest): string | null {
  return request.description ?? request.title ?? request.questions[0]?.question ?? null;
}

function pendingInputSummary(request: PendingInputRequest): string {
  // Masked like the card it opens: the prose can quote a command and its secret.
  return redactCommandLine(pendingInputProse(request) ?? "Waiting for you").trim();
}

const PENDING_INPUT_HIDDEN_CHARS_HINT =
  "Has characters a screen does not draw, such as a carriage return or a direction mark. Open the card to see each one named.";

/**
 * True when the card holds a character a screen would not draw, in its prose
 * or in the command or path it asks about. A one-line row cannot name them,
 * and its trim drops some, so the row shows a mark instead.
 */
function pendingInputHasHiddenChars(request: PendingInputRequest): boolean {
  return hasHiddenApprovalChars(pendingInputProse(request))
    || hasHiddenApprovalChars(approvalRequestDetail(request)?.text);
}

function HiddenCharsMark() {
  return (
    <span
      role="img"
      aria-label={PENDING_INPUT_HIDDEN_CHARS_HINT}
      title={PENDING_INPUT_HIDDEN_CHARS_HINT}
      className="inline-flex shrink-0 self-center text-warning"
      data-testid="pending-input-hidden-chars"
    >
      <Warning size={12} weight="fill" aria-hidden />
    </span>
  );
}

/**
 * The cards waiting in this chat when there is more than one, on one line over
 * the open card: which one this is, what comes next, and a step either way.
 * The line opens the whole list, one row per card naming who asks (a subagent
 * or the main agent), the open one marked.
 */
export function PendingInputStack({
  entries,
  activeItemId,
  onSelect,
}: {
  entries: readonly PendingInputStackEntry[];
  activeItemId: string | null;
  onSelect: (itemId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (entries.length < 2) return null;
  const activeIndex = Math.max(0, entries.findIndex((entry) => entry.itemId === activeItemId));
  const at = (step: number) => entries[(activeIndex + step + entries.length) % entries.length]!;
  const next = at(1);
  const nextAsker = next.request.subagent?.name;
  return (
    <div className="ade-pc-waiting border-b border-border/10 px-3 py-1 font-sans text-[length:calc(var(--chat-font-size)*12/14)] text-fg/60" data-testid="pending-input-stack">
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((open) => !open)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-fg/[0.04]"
        >
          <span className="shrink-0 font-medium tabular-nums text-fg/80">{activeIndex + 1} of {entries.length} waiting</span>
          <CaretDown size={10} weight="bold" className={cn("shrink-0 transition-transform", expanded && "rotate-180")} aria-hidden />
          {expanded ? null : (
            <>
              {entries.some((entry) => entry.itemId !== activeItemId && pendingInputHasHiddenChars(entry.request)) ? <HiddenCharsMark /> : null}
              <span className="min-w-0 truncate">Next: {nextAsker ? `${nextAsker}, ` : ""}{pendingInputSummary(next.request)}</span>
            </>
          )}
        </button>
        {([[-1, "Previous question", CaretLeft], [1, "Next question", CaretRight]] as const).map(([step, label, Icon]) => (
          <button
            key={label}
            type="button"
            aria-label={label}
            title={label}
            onClick={() => onSelect(at(step).itemId)}
            className="grid size-6 shrink-0 place-items-center rounded-md transition-colors hover:bg-fg/[0.07] hover:text-fg"
          >
            <Icon size={12} weight="bold" aria-hidden />
          </button>
        ))}
      </div>
      <ul id={listId} hidden={!expanded} className="max-h-44 overflow-y-auto pb-1">
        {(expanded ? entries : []).map((entry) => {
          const active = entry.itemId === activeItemId;
          return (
            <li key={entry.itemId}>
              <button
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => {
                  onSelect(entry.itemId);
                  setExpanded(false);
                }}
                className={cn(
                  "flex w-full min-w-0 items-baseline gap-2 rounded-md px-1.5 py-1 text-left transition-colors",
                  active ? "bg-fg/[0.07] text-fg/85" : "hover:bg-fg/[0.04]",
                )}
              >
                <span className="shrink-0 font-medium">{pendingInputAskerName(entry.request)}</span>
                {pendingInputHasHiddenChars(entry.request) ? <HiddenCharsMark /> : null}
                <span className="min-w-0 truncate">{pendingInputSummary(entry.request)}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
