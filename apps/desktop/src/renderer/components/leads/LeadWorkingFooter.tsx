import React from "react";
import type { SessionLeadConfig } from "../../../shared/lead";
import { clipWords, ctoLatestStepWords } from "../chat/cto/ctoToolWords";
import type { ChatWorkLogEntry } from "../chat/chatTranscriptRows";
import { LeadAvatar } from "./LeadAvatar";

/** What the chat pane knows about a Lead at work; the transcript adds the live step. */
export type LeadWorkingInfo = {
  lead: SessionLeadConfig;
  seed: string;
  /** The Lead's own words for what it is doing (`daex chat note`). */
  statusNote: string | null;
  /** What each subagent running inside the Lead's session does. */
  subagentLabels: readonly string[];
  /** The titles of the Lead's child chats at work. */
  threadTitles: readonly string[];
  /** A child chat that waits for the person while the others work on. */
  waitingThread: { title: string; onOpen: () => void } | null;
  onOpenManaging: () => void;
};

/** Steps that say less than the names of the crew or the Lead's own note. */
const VAGUE_STEPS: ReadonlySet<string> = new Set(["Starting a helper", "Running a command", "Finding the right tool"]);
/** A note about work that is over, left from an earlier turn. */
const FINISHED_NOTE = /\b(?:done|completed?|summarized|finished)[\s.!…]*$/i;
const VAGUE_ACTIVITY = /^(?:calling tool|running command|tool calling|working)[\s.…]*$/i;

function liveStep(entries: readonly ChatWorkLogEntry[]): string | null {
  const known = ctoLatestStepWords(entries);
  if (known) return known;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.status !== "running") continue;
    if (entry.entryKind === "command") return "Running a command";
    if (entry.entryKind === "web_search") return "Searching the web";
  }
  return null;
}

function crewLabel(raw: string, max: number): string {
  const text = raw.trim().replace(/^running\s+/i, "");
  return clipWords(text.charAt(0).toUpperCase() + text.slice(1), max);
}

function crewCount(total: number): string {
  return `${total} ${total === 1 ? "thread" : "threads"}`;
}

function crewLine(subagentLabels: readonly string[], threadTitles: readonly string[]): string {
  const labels = [...subagentLabels, ...threadTitles];
  if (labels.length === 1) {
    const label = crewLabel(labels[0]!, 42);
    // A subagent's label says what it does; a thread's title only names it.
    return threadTitles.length === 1 && label.length <= 30 ? `Working on ${label}` : label;
  }
  const named = labels.slice(0, 2).map((label) => crewLabel(label, 28)).join(", ");
  const more = labels.length > 2 ? ` +${labels.length - 2} more` : "";
  return `${crewCount(labels.length)} working · ${named}${more}`;
}

/** The clearest plain words for what goes on now: never a raw tool name, never a finished note. */
function workingLine({
  toolEntries,
  activity,
  statusNote,
  subagentLabels,
  threadTitles,
}: Pick<LeadWorkingInfo, "statusNote" | "subagentLabels" | "threadTitles"> & {
  toolEntries: readonly ChatWorkLogEntry[];
  activity: string | null;
}): string {
  const step = liveStep(toolEntries);
  const crew = subagentLabels.length + threadTitles.length;
  if (step && !VAGUE_STEPS.has(step)) {
    return crew > 0 ? `${step} · ${crewCount(crew)} working` : step;
  }
  if (crew > 0) return crewLine(subagentLabels, threadTitles);
  const note = statusNote?.trim();
  if (note && !FINISHED_NOTE.test(note)) return note;
  if (step) return step;
  const said = activity?.trim();
  return said && !VAGUE_ACTIVITY.test(said) && !/^thinking/i.test(said) ? said : "Thinking…";
}

/**
 * The last line of a Lead's thread while the Lead or its crew works: its avatar
 * at work and what it does. A click opens the pane that lists its threads, or
 * the one thread that waits for the person.
 */
export const LeadWorkingFooter = React.memo(function LeadWorkingFooter({
  lead,
  seed,
  waitingThread,
  onOpenManaging,
  ...work
}: LeadWorkingInfo & {
  /** The live turn's tool calls; empty while only the crew works. */
  toolEntries: readonly ChatWorkLogEntry[];
  /** The live turn's generic label ("Editing file App.tsx"), for when no tool call has plain words. */
  activity: string | null;
}) {
  const stillWorking = work.subagentLabels.length + work.threadTitles.length;
  const line = waitingThread
    ? `${crewLabel(waitingThread.title, 42)} needs you${stillWorking > 0 ? ` · ${crewCount(stillWorking)} still working` : ""}`
    : workingLine(work);
  const title = waitingThread
    ? `Open ${waitingThread.title}`
    : work.threadTitles.length > 0 ? "Show managed threads" : "Show activity";
  return (
    <button
      type="button"
      onClick={waitingThread?.onOpen ?? onOpenManaging}
      title={title}
      data-testid="lead-working-footer"
      // The padding is the ring's room: the transcript clips at its edge.
      className="group inline-flex min-w-0 max-w-full items-center gap-2.5 rounded-lg p-1 pr-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
    >
      <LeadAvatar lead={lead} seed={seed} size={28} state={waitingThread ? "blocked" : "working"} />
      <span
        role="status"
        className="min-w-0 truncate text-[length:calc(var(--chat-font-size)*13/14)] text-fg/80 transition-colors group-hover:text-fg"
      >
        {line}
      </span>
    </button>
  );
});
