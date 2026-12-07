import { useState, type ReactNode } from "react";
import { CaretDown, CaretRight, CheckCircle, Circle, Robot, XCircle } from "@phosphor-icons/react";
import { cn } from "../ui/cn";
import { describeSpawnWakeGroup, SPAWN_WAKE_STATUS_LABEL } from "./chatSubagentCardGrid";
import type { SpawnWakeDividerRenderEvent } from "./chatTranscriptRows";

const SPAWN_WAKE_STATUS = {
  completed: { Icon: CheckCircle, label: SPAWN_WAKE_STATUS_LABEL.completed, tone: "text-emerald-300/85" },
  failed: { Icon: XCircle, label: SPAWN_WAKE_STATUS_LABEL.failed, tone: "text-red-300/85" },
  stopped: { Icon: Circle, label: SPAWN_WAKE_STATUS_LABEL.stopped, tone: "text-fg/45" },
} as const;

/** One returned child, as a button that opens it: the wake divider's body. */
export function SpawnWakeChildButton({
  event,
  botFace = null,
  onOpen,
}: {
  event: SpawnWakeDividerRenderEvent;
  botFace?: ReactNode;
  onOpen: () => void;
}) {
  const firstLine = event.summary?.split("\n")[0]?.trim() ?? "";
  // Show a meaningful headline for completed or failed turns, suppressing
  // generic status-only placeholders so the status pill isn't printed twice.
  const genericSummary = /^(?:(?:Subagent|Chat) )?turn (?:finished|failed|stopped|interrupted)\.?$/i.test(firstLine);
  const summary = event.status !== "stopped" && firstLine && !genericSummary
    ? firstLine
    : event.status === "failed" && event.failureKind?.trim()
      ? event.failureKind.trim().replace(/[_-]+/g, " ")
      : "";
  const { Icon: StatusIcon, label: statusLabel, tone: statusTone } = SPAWN_WAKE_STATUS[event.status];
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group inline-flex min-w-0 max-w-[var(--chat-content-width,52rem)] items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left font-sans text-[length:calc(var(--chat-font-size)*11/14)] text-fg/55 transition-colors hover:bg-fg/[0.05] hover:text-fg/80"
      title={`Open ${event.spawnKind === "peer" ? "chat" : "subagent"} "${event.childTitle}"`}
    >
      {botFace ?? <Robot size={12} weight="duotone" className="shrink-0 text-violet-300/80" aria-hidden />}
      <span className="max-w-[16rem] shrink-0 truncate font-medium text-fg/80">{event.childTitle}</span>
      <span className={cn("inline-flex shrink-0 items-center gap-1", statusTone)}>
        <StatusIcon size={11} weight="fill" aria-hidden />
        {statusLabel}
      </span>
      {event.childMachineName ? <span className="shrink-0 text-fg/40">· {event.childMachineName}</span> : null}
      {summary ? <span data-chat-find-text="" className="min-w-0 truncate text-fg/45">· {summary}</span> : null}
      <CaretRight size={10} weight="bold" className="shrink-0 text-fg/35 group-hover:text-fg/60" aria-hidden />
    </button>
  );
}

/**
 * Several children back at once, on one hairline row. Collapsed it says how
 * they ended; opened, it lists each child as the same button a lone divider
 * draws, so every child stays one click away.
 */
export function SpawnWakeGroupDivider({
  dividers,
  onOpen,
}: {
  dividers: SpawnWakeDividerRenderEvent[];
  onOpen: (divider: SpawnWakeDividerRenderEvent) => void;
}) {
  const [open, setOpen] = useState(false);
  const status = dividers.some((divider) => divider.status === "failed")
    ? "failed"
    : dividers.some((divider) => divider.status === "stopped") ? "stopped" : "completed";
  const { Icon: StatusIcon, tone: statusTone } = SPAWN_WAKE_STATUS[status];
  const sentence = describeSpawnWakeGroup(dividers);
  return (
    <div className="my-3 flex flex-col gap-1" data-spawn-wake-group={dividers.length}>
      <div className="flex items-center gap-2">
        <span className="h-px w-4 shrink-0 bg-violet-300/[0.12]" />
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="group inline-flex min-w-0 max-w-[var(--chat-content-width,52rem)] items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left font-sans text-[length:calc(var(--chat-font-size)*11/14)] text-fg/55 transition-colors hover:bg-fg/[0.05] hover:text-fg/80"
          title={open ? "Hide the list" : "Show each one"}
        >
          <Robot size={12} weight="duotone" className="shrink-0 text-violet-300/80" aria-hidden />
          <StatusIcon size={11} weight="fill" className={cn("shrink-0", statusTone)} aria-hidden />
          <span data-chat-find-text="" className="min-w-0 truncate font-medium text-fg/75">{sentence}</span>
          {open
            ? <CaretDown size={10} weight="bold" className="shrink-0 text-fg/35 group-hover:text-fg/60" aria-hidden />
            : <CaretRight size={10} weight="bold" className="shrink-0 text-fg/35 group-hover:text-fg/60" aria-hidden />}
        </button>
        <span className="h-px min-w-4 flex-1 bg-violet-300/[0.12]" />
      </div>
      {open ? (
        <div className="ml-6 flex flex-col items-start gap-0.5">
          {dividers.map((divider, index) => (
            <div key={`${divider.childSessionId}:${index}`} className="flex min-w-0 max-w-full" data-spawn-wake-child={divider.childSessionId}>
              <SpawnWakeChildButton event={divider} onOpen={() => onOpen(divider)} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
