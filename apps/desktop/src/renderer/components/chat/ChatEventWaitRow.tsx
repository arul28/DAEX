import { useState } from "react";
import { X } from "@phosphor-icons/react";
import type { ChatEventWait } from "../../../shared/chatEventWait";
import { useMinuteClock } from "../../hooks/useMinuteClock";
import { EventWaitFacts, EventWaitGlyph } from "../automations/EventWaitRows";
import {
  canCancelEventWait,
  eventWaitProgress,
  eventWaitSentence,
  eventWaitStatus,
  eventWaitTime,
} from "../automations/eventWaitPresentation";
import { toneTextCls } from "../automations/webhookSurface";
import { cn } from "../ui/cn";

/**
 * One event wait in the Chat Actions Schedule section. It reads like the
 * scheduled work beside it (`ScheduledWorkRow`): a state mark, the title, then
 * what wakes the chat and until when. A press opens the wait's details.
 */
export function ChatEventWaitRow({ wait, onCancel }: { wait: ChatEventWait; onCancel: () => void }) {
  const [open, setOpen] = useState(false);
  const nowMs = useMinuteClock(true);
  const status = eventWaitStatus(wait.status);
  const progress = wait.status === "waiting" ? eventWaitProgress(wait) : null;
  const failed = wait.status === "failed";
  const cancellable = canCancelEventWait(wait);
  const sentence = eventWaitSentence(wait);
  const time = eventWaitTime(wait, nowMs);
  return (
    <div
      data-event-wait={wait.id}
      data-event-wait-status={wait.status}
      className="group rounded-md transition-colors duration-150 hover:bg-fg/[0.035]"
    >
      <div className="relative">
        <button
          type="button"
          onClick={() => setOpen((current) => !current)}
          aria-expanded={open}
          title={open ? undefined : `${wait.title}\n${sentence}`}
          className="block min-h-[42px] w-full min-w-0 rounded-md px-2 py-1.5 text-left font-sans outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
        >
          <span className={cn("flex min-w-0 items-start gap-1.5", cancellable && "pr-[26px]")}>
            {/* As wide as a schedule's dot, so every title in the section lines up. */}
            <span className="flex h-5 w-2 shrink-0 items-center justify-center"><EventWaitGlyph wait={wait} size={10} /></span>
            <span
              className={cn(
                "min-w-0 flex-1 text-[12.5px] leading-5",
                open ? "break-words" : "truncate",
                failed ? "text-rose-200/85" : "text-fg/70",
              )}
            >
              {wait.title}
            </span>
            <span
              className={cn(
                "shrink-0 whitespace-nowrap text-[10.5px] leading-5 tabular-nums",
                status.tone === "neutral" ? "text-fg/45" : toneTextCls[status.tone],
              )}
            >
              {progress ? `${progress.done} of ${progress.total} done` : status.label.toLowerCase()}
            </span>
          </span>
          <span className={cn("block min-w-0 pl-3.5 text-[10.5px] leading-4 text-fg/38", open ? "break-words" : "truncate")}>
            <span className="text-fg/50">event</span>
            {` · ${sentence}`}
          </span>
          {time ? (
            <span className="block min-w-0 truncate pl-3.5 text-[10px] leading-4 text-sky-300/45">{time}</span>
          ) : null}
        </button>
        {cancellable ? (
          <button
            type="button"
            onClick={onCancel}
            aria-label={`Cancel wait: ${wait.title}`}
            title="Cancel wait"
            className={cn(
              "absolute right-2 top-1.5 flex h-5 w-5 items-center justify-center rounded-sm text-fg/25 transition-all hover:bg-fg/[0.06] hover:text-rose-200/80 group-hover:opacity-100 focus-visible:opacity-100",
              !open && "opacity-0 [@media(hover:none)]:opacity-100",
            )}
          >
            <X aria-hidden size={11} weight="bold" />
          </button>
        ) : null}
      </div>
      {open ? <div className="pb-2.5 pl-[22px] pr-2 pt-1 font-sans [&_dt]:w-20"><EventWaitFacts wait={wait} /></div> : null}
    </div>
  );
}
