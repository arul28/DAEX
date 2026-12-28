import React, { useEffect, useRef, useState } from "react";
import type { SessionLeadConfig } from "../../../shared/lead";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import { SESSION_TONE_TEXT_CLASS } from "../../../shared/sessionStatusPresentation";
import { usePrefersReducedMotion } from "../../hooks/usePrefersReducedMotion";
import { useAppearanceStore } from "../../state/appearanceStore";
import { clipWords, ctoLatestStepWords } from "../chat/cto/ctoToolWords";
import type { ChatWorkLogEntry } from "../chat/chatTranscriptRows";
import { cn } from "../ui/cn";
import { LeadWorkingAvatar } from "./LeadWorkingAvatar";
import "./leadWorkingFooter.css";

/** What the chat pane knows about a Lead and its crew; the transcript adds the live step. */
export type LeadWorkingInfo = {
  lead: SessionLeadConfig;
  seed: string;
  /** The Lead's own words for what it is doing (`daex chat note`). */
  statusNote: string | null;
  /** What each subagent running inside the Lead's session does. */
  subagentLabels: readonly string[];
  /** The titles of the Lead's child chats at work. */
  threadTitles: readonly string[];
  /** The latest reported activity of a child chat at work. */
  crewProgress: string | null;
  /** The first child chat that waits for the person with no card here, what it asks, and how many others do. */
  waitingThread: { title: string; asks: string; others: number; onOpen: () => void } | null;
  /** The Lead's own turn runs. */
  leadAtWork: boolean;
  compacting: boolean;
  /** What a Lead waits for while neither it nor its crew works. */
  waitsFor: string | null;
  onOpenManaging: () => void;
};

/** Steps that say less than the Lead's own note or what its crew does. */
const VAGUE_STEPS: ReadonlySet<string> = new Set([
  "Starting a helper",
  "Checking helpers",
  "Running a command",
  "Finding the right tool",
  "Reading a file",
  "Searching the project",
  "Planning",
]);
/** A note about work that is over, left from an earlier turn. */
const FINISHED_NOTE = /\b(?:done|completed?|summarized|finished)[\s.!…]*$/i;
/** One word that only says that something goes on. */
const FILLER_NOTE = /^(?:working|thinking|coordinating|monitoring|waiting|planning|running|busy)[\s.!…]*$/i;
const VAGUE_ACTIVITY = /^(?:calling tool|running command|tool calling|working|thinking.*)[\s.…]*$/i;

function liveStep(entries: readonly ChatWorkLogEntry[]): string | null {
  const known = ctoLatestStepWords(entries);
  if (known === "Reading a file") {
    const path = entries.findLast((entry) => entry.status === "running" && entry.toolName === "Read")?.args;
    const file = path && typeof path === "object" ? (path as { file_path?: unknown }).file_path : null;
    const name = typeof file === "string" ? basenameCrossPlatform(file) : null;
    return name ? `Reading ${name}` : known;
  }
  if (known) return known;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.status !== "running") continue;
    if (entry.entryKind === "command") return "Running a command";
    if (entry.entryKind === "web_search") return "Searching the web";
  }
  return null;
}

/** A status line that says what goes on now; null for a finished or empty one. */
function usableNote(raw: string | null): string | null {
  const note = raw?.trim();
  return note && !FINISHED_NOTE.test(note) && !FILLER_NOTE.test(note) ? note : null;
}

function crewLabel(raw: string): string {
  const text = raw.trim().replace(/^running\s+/i, "");
  return clipWords(text.charAt(0).toUpperCase() + text.slice(1), 42);
}

/** Never lists titles: a click opens the pane that does. */
function crewLine(subagentLabels: readonly string[], threadTitles: readonly string[]): string | null {
  const total = subagentLabels.length + threadTitles.length;
  if (total === 0) return null;
  if (total > 1) return `Working on ${total} threads`;
  // A subagent's label says what it does; a thread's title only names it.
  if (subagentLabels.length === 1) return crewLabel(subagentLabels[0]!) || "Working on 1 thread";
  const title = crewLabel(threadTitles[0]!);
  if (!title) return "Working on 1 thread";
  return title.length <= 30 ? `Working on ${title}` : title;
}

/**
 * One short phrase for what goes on now: the Lead's own concrete step, its
 * status line, its only thread's status line, then how many threads work.
 * Never a raw tool name, a finished note or a list of titles.
 */
function workingLine({
  toolEntries,
  activity,
  statusNote,
  subagentLabels,
  threadTitles,
  crewProgress,
  leadAtWork,
  waitsFor,
}: Pick<LeadWorkingInfo, "statusNote" | "subagentLabels" | "threadTitles" | "crewProgress" | "leadAtWork" | "waitsFor"> & {
  toolEntries: readonly ChatWorkLogEntry[];
  activity: string | null;
}): string {
  if (!leadAtWork && subagentLabels.length + threadTitles.length === 0) {
    return waitsFor ?? "Waiting for your next message";
  }
  const step = leadAtWork ? liveStep(toolEntries) : null;
  if (step && !VAGUE_STEPS.has(step)) return step;
  const said = activity?.trim();
  const detail = said && !VAGUE_ACTIVITY.test(said) ? said.replace(/(?:…|\.{3})$/, "") : null;
  if (leadAtWork && detail && !VAGUE_STEPS.has(detail)) return detail;
  // Its own line tells of its own turn: while only the crew works, it is from before.
  const crew = usableNote(crewProgress);
  const count = subagentLabels.length + threadTitles.length;
  return (leadAtWork ? usableNote(statusNote) : null)
    ?? (crew && count > 1 ? count + " working · " + crew : crew)
    ?? crewLine(subagentLabels, threadTitles)
    ?? step
    ?? detail
    ?? "Thinking";
}

/** Quick tool calls would swap the line several times a second; each one stays at least this long. */
const LINE_HOLD_MS = 1_500;

/** `line`, held for a moment before the next one. A wait for the person shows, and goes, at once. */
function useSteadyLine(line: string, urgent: boolean): string {
  const [shown, setShown] = useState({ line, urgent });
  const changedAt = useRef(Date.now());
  const now = urgent || shown.urgent;
  useEffect(() => {
    if (line === shown.line && urgent === shown.urgent) return undefined;
    const timer = window.setTimeout(() => {
      changedAt.current = Date.now();
      setShown({ line, urgent });
    }, now ? 0 : Math.max(0, changedAt.current + LINE_HOLD_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [line, now, shown, urgent]);
  return now ? line : shown.line;
}

/** Three dots after the line while work goes on. CSS only: nothing renders, and they keep their width. */
function WorkingDots({ still }: { still: boolean }) {
  return (
    <span aria-hidden className="ade-lead-dots" data-still={still || undefined} data-testid="lead-working-dots">
      <span>.</span><span>.</span><span>.</span>
    </span>
  );
}

/**
 * The last line of a Lead's thread: its avatar and what it or its crew does,
 * with moving dots while any of them works, else what the Lead waits for. A click opens the pane that lists its threads, or
 * the one thread that waits for the person; when several wait, the pane.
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
  const crewAtWork = work.subagentLabels.length + work.threadTitles.length;
  const atWork = work.compacting || work.leadAtWork || crewAtWork > 0;
  const systemReduced = usePrefersReducedMotion();
  const reduced = useAppearanceStore((s) => s.interfacePreferences.reduceMotion) || systemReduced;
  const animate = atWork && !waitingThread && !reduced;
  const line = useSteadyLine(
    waitingThread ? crewLabel(waitingThread.title) : work.compacting ? "Compacting" : workingLine(work),
    waitingThread != null || work.compacting || !atWork,
  );
  const others = waitingThread?.others ?? 0;
  const asks = waitingThread ? `${waitingThread.asks}${others > 0 ? ` (and ${others} more)` : ""}` : "";
  const title = waitingThread
    ? `${waitingThread.title} needs you: ${asks}\n${others > 0 ? "Show managed threads" : "Open the chat"}`
    : `${line}\n${work.threadTitles.length > 0 ? "Show managed threads" : "Show activity"}`;
  return (
    <>
      <button
        type="button"
        onClick={waitingThread && others === 0 ? waitingThread.onOpen : onOpenManaging}
        title={title}
        data-testid="lead-working-footer"
        // Leave room for the avatar to lift without clipping at the transcript edge.
        className="group inline-flex min-w-0 max-w-full items-center gap-2.5 rounded-lg p-1 pr-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
      >
        <LeadWorkingAvatar lead={lead} seed={seed} active={animate} />
        <span
          className="flex min-w-0 text-[length:calc(var(--chat-font-size)*13/14)] text-fg/80 transition-colors group-hover:text-fg"
        >
          <span className="min-w-0 truncate">{line}</span>
          {waitingThread ? (
            <>
              {/* Never clipped: it is what asks the person to act. */}
              <span className={cn("shrink-0 whitespace-pre", SESSION_TONE_TEXT_CLASS.amber)}> needs you: </span>
              <span className="min-w-0 shrink-[0.4] truncate" data-testid="lead-waiting-asks">{asks}</span>
            </>
          ) : null}
          {waitingThread && atWork ? (
            <span className="shrink-0 whitespace-pre">{crewAtWork > 0 ? ` · ${crewAtWork} working` : " · working"}</span>
          ) : null}
          {atWork ? <WorkingDots still={!animate} /> : null}
        </span>
      </button>
      {/* Read aloud only when the person must act, not at every step. */}
      <span role="status" className="sr-only">{waitingThread ? `${waitingThread.title} needs you: ${asks}` : ""}</span>
    </>
  );
});
