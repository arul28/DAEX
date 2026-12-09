import React, { useContext, useEffect, useId, useRef, useState } from "react";
import { ArrowSquareOut, CaretDown, CaretRight, CheckCircle, Hourglass, Prohibit, WarningCircle } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { normalizeBotLook } from "../../../shared/botRegistry";
import {
  isScoutAskTool,
  readScoutAskCall,
  scoutAskHandoff,
  type ScoutHandoff,
  type ScoutHandoffState,
} from "../../../shared/chatHandoff";
import { isBotId } from "../../../shared/types/bots";
import { useBot, useBotIdNamed, useBotsLoad } from "../../state/botsStore";
import { formatElapsedSince } from "../../lib/format";
import { subscribeToTicker } from "../../lib/ticker";
import { cn } from "../ui/cn";
import { BotAvatar } from "./avatar/BotAvatar";
import { ScoutHandoffContext, useOpenScoutThread } from "./handoffNavigation";
import type { ChatWorkLogEntry } from "../chat/chatTranscriptRows";
import { ctoToolBaseName } from "../chat/cto/ctoToolWords";
import { MarkdownBlock } from "../chat/chatMarkdownBlock";

function isScoutAskEntry(entry: ChatWorkLogEntry): boolean {
  return entry.entryKind === "tool" && Boolean(entry.toolName) && isScoutAskTool(ctoToolBaseName(entry.toolName, entry.mcp?.tool ?? null));
}

/** The ask entries of a tool group, in order. */
export function scoutAskEntries(entries: readonly ChatWorkLogEntry[]): ChatWorkLogEntry[] {
  return entries.filter(isScoutAskEntry);
}

export function hasScoutAskEntries(entries: readonly ChatWorkLogEntry[]): boolean {
  return entries.some(isScoutAskEntry);
}

/** A tool group's ask cards, one per ask. */
export function ScoutHandoffCards({ entries }: { entries: readonly ChatWorkLogEntry[] }) {
  const asks = scoutAskEntries(entries);
  if (asks.length === 0) return null;
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-1" data-testid="scout-handoff-cards">
      {asks.map((entry) => <ScoutHandoffCard key={entry.id} entry={entry} />)}
    </div>
  );
}

/**
 * An ask still waiting after this long, with no reply in the transcript,
 * stops counting: its badge goes quiet ("No answer yet") instead of a pulse
 * with "3d". Nothing is checked or sent either way.
 */
const STALE_ASK_MS = 24 * 60 * 60 * 1000;
const STALE_WORDS = "No answer yet";

const LIVE_TONE = "border-accent/25 bg-accent/[0.08] text-accent-text";
const QUIET_TONE = "border-fg/[0.10] bg-fg/[0.04] text-fg/55";
const ERROR_TONE = "border-error/25 bg-error/[0.07] text-error";

/** Each state's words, tone and glyph (a live state shows a pulse instead, unless it went quiet). */
const STATE_LOOK: Record<ScoutHandoffState, { words: string; tone: string; Glyph: typeof CheckCircle | null }> = {
  sending: { words: "Sending…", tone: LIVE_TONE, Glyph: null },
  waking: { words: "Waking…", tone: LIVE_TONE, Glyph: null },
  working: { words: "Working…", tone: LIVE_TONE, Glyph: null },
  needs_you: { words: "Needs you", tone: "border-warning/35 bg-warning/[0.12] text-warning", Glyph: WarningCircle },
  replied: { words: "Replied", tone: "border-success/25 bg-success/[0.08] text-success", Glyph: CheckCircle },
  no_reply: { words: "No reply", tone: QUIET_TONE, Glyph: Hourglass },
  failed: { words: "Couldn't answer", tone: ERROR_TONE, Glyph: WarningCircle },
  not_sent: { words: "Not sent", tone: ERROR_TONE, Glyph: Prohibit },
};

const LIVE_STATES: ReadonlySet<ScoutHandoffState> = new Set(["sending", "waking", "working", "needs_you"]);

/**
 * True once `sinceMs + afterMs` has passed. One timer at that moment flips it,
 * so a row left open goes quiet on time; nothing repeats or polls.
 */
function usePassed(sinceMs: number, afterMs: number): boolean {
  const deadline = sinceMs + afterMs;
  const [passed, setPassed] = useState(() => Number.isFinite(deadline) && Date.now() >= deadline);
  useEffect(() => {
    if (!Number.isFinite(deadline)) return undefined;
    const left = deadline - Date.now();
    if (left <= 0) {
      setPassed(true);
      return undefined;
    }
    setPassed(false);
    const timer = window.setTimeout(() => setPassed(true), left);
    return () => window.clearTimeout(timer);
  }, [deadline]);
  return passed;
}

/** Elapsed time written straight to the node on the shared one-second timer: no re-render per tick. */
function Elapsed({ sinceIso }: { sinceIso: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!Number.isFinite(Date.parse(sinceIso))) return undefined;
    const paint = () => {
      if (ref.current) ref.current.textContent = formatElapsedSince(sinceIso);
    };
    paint();
    return subscribeToTicker(1000, paint);
  }, [sinceIso]);
  return <span ref={ref} className="tabular-nums" />;
}

function StateBadge({ state, since, stale = false }: { state: ScoutHandoffState; since: string | null; stale?: boolean }) {
  const live = LIVE_STATES.has(state) && state !== "needs_you" && !stale;
  const look = STATE_LOOK[state];
  const tone = stale && LIVE_STATES.has(state) && state !== "needs_you" ? QUIET_TONE : look.tone;
  const Glyph = look.Glyph;
  return (
    <span
      className={cn(
        "inline-flex h-[20px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 font-sans text-[length:calc(var(--chat-font-size)*10.5/14)] font-medium",
        tone,
      )}
      data-handoff-state={state}
    >
      {live ? (
        <span className="relative inline-flex h-1.5 w-1.5 shrink-0" aria-hidden>
          <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-50" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-current" />
        </span>
      ) : Glyph ? <Glyph size={11} weight="fill" className="shrink-0" aria-hidden /> : null}
      <span>{stale && LIVE_STATES.has(state) ? STALE_WORDS : look.words}</span>
      {live && since ? (
        <>
          <span className="opacity-50" aria-hidden>·</span>
          <Elapsed sinceIso={since} />
        </>
      ) : null}
    </span>
  );
}

const ANSWER_PREVIEW_CHARS = 420;
const ANSWER_PREVIEW_LINES = 6;

/** Why a handoff stands where it does, for its open row. */
function handoffNote(handoff: ScoutHandoff, name: string, gone: boolean): string | null {
  if (gone) return `This ${BRAND.BOT_NOUN} is no longer on your account.`;
  switch (handoff.state) {
    case "needs_you": {
      const waiting = `${name} is waiting on you; it answers once you reply in its thread.`;
      return handoff.reason ? `${waiting} ${handoff.reason}` : waiting;
    }
    case "waking":
      return `Its ${BRAND.NAME} Cloud computer is waking; the answer comes back here.`;
    case "working": {
      // A wait that stopped keeps saying so beside what the scout is doing.
      const parts = [handoff.activity ? `Now: ${handoff.activity}` : null, handoff.reason].filter(Boolean);
      return parts.length ? parts.join(" ") : "The answer comes back into this chat.";
    }
    case "sending":
      return handoff.reason ?? "The answer comes back into this chat.";
    case "no_reply":
      return handoff.reason ?? "It finished its turn without a reply.";
    default:
      return handoff.reason;
  }
}

/**
 * One ask of a scout, live, on one line: the scout's face and name, the
 * question, where it stands (`scoutAskHandoff`) and a way to its thread
 * ("Answer" when it waits on the person). A click opens the whole question,
 * the answer when it came, and why it stands where it does. "Open thread"
 * goes to the scout and the app keeps the way back (`HandoffBackPill`). It
 * reads only the transcript and the scouts registry the app already follows:
 * nothing is sent, loaded or polled.
 */
export function ScoutHandoffCard({ entry }: { entry: ChatWorkLogEntry }) {
  const { replies } = useContext(ScoutHandoffContext);
  const baseName = ctoToolBaseName(entry.toolName, entry.mcp?.tool ?? null);
  const call = readScoutAskCall(baseName, entry.args, entry.result, entry.status === "failed" || entry.status === "interrupted");
  // An ask by name (older `askBot` results carry no id): the one scout with that name.
  const namedBotId = useBotIdNamed(call?.botId ? null : call?.botRef);
  const registryBotId = call?.botId && isBotId(call.botId) ? call.botId : namedBotId;
  const bot = useBot(registryBotId);
  const { load } = useBotsLoad();
  const openThread = useOpenScoutThread();
  const [open, setOpen] = useState(false);
  const [showsAll, setShowsAll] = useState(false);
  const panelId = useId();
  const reply = call?.requestId ? replies.get(call.requestId) ?? null : null;
  const status = bot?.status ?? null;
  // A scout the registry no longer has (deleted, or another account's): no thread to open.
  const gone = Boolean(registryBotId) && load === "ready" && !bot;
  const asked = call
    ? scoutAskHandoff(
      call,
      entry.status === "running",
      reply,
      status ? { working: status.working, needsYou: status.needsYou, activity: status.activity } : null,
    )
    : null;
  // A deleted scout will not answer an ask still waiting.
  const handoff = asked && gone && LIVE_STATES.has(asked.state) ? { ...asked, state: "no_reply" as const } : asked;
  // Only an ask still waiting on the scout can go quiet, so only it arms the timer.
  const waiting = handoff !== null && LIVE_STATES.has(handoff.state) && handoff.state !== "needs_you";
  const stale = usePassed(waiting ? Date.parse(entry.createdAt ?? "") : Number.NaN, STALE_ASK_MS) && waiting;
  if (!call || !handoff) return null;

  const name = bot?.name ?? call.botName ?? (call.botRef && !isBotId(call.botRef) ? call.botRef : null) ?? `a ${BRAND.BOT_NOUN}`;
  const canOpen = Boolean(registryBotId) && !gone;
  const look = bot?.look ?? normalizeBotLook(null, registryBotId ?? call.botRef ?? "scout");
  const live = LIVE_STATES.has(handoff.state) && !stale;
  const needsYou = handoff.state === "needs_you";
  const answer = handoff.state === "replied" ? handoff.answer ?? "" : "";
  const long = answer.length > ANSWER_PREVIEW_CHARS || answer.split("\n").length > ANSWER_PREVIEW_LINES;
  const words = stale ? STALE_WORDS : STATE_LOOK[handoff.state].words;
  const note = stale ? "No answer after a day. Its thread has where it stands." : handoffNote(handoff, name, gone);
  const small = "text-[length:calc(var(--chat-font-size)*11.5/14)]";
  const toggle = () => setOpen((value) => !value);

  return (
    <div
      className={cn(
        "min-w-0 max-w-full overflow-hidden border font-sans transition-[border-radius,background-color]",
        open ? "rounded-xl" : "rounded-2xl",
        needsYou ? "border-warning/35 bg-warning/[0.05]" : "border-fg/[0.08] bg-fg/[0.03] hover:border-fg/[0.12]",
      )}
      data-testid="scout-handoff-card"
      data-handoff-tool={call.tool}
      data-handoff-state={handoff.state}
    >
      <div className="group flex min-w-0 items-center">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={`Asked ${name}: ${call.question} (${words})`}
          title={open ? undefined : call.question || undefined}
          onClick={toggle}
          className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-3 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-fg/20"
        >
          {/* A still: the badge already says it is live. */}
          <BotAvatar look={look} size={16} state="still" className="shrink-0" />
          {/* The scout's name keeps its room; the question gives way first. */}
          <span className={cn("min-w-0 max-w-[12rem] truncate font-medium text-fg/75", small)}>{name}</span>
          {!open && call.question ? (
            // Basis 0: the question takes only the room left, so a narrow row drops it before the name.
            <span className={cn("min-w-0 flex-1 basis-0 truncate text-fg/50", small)}>{call.question}</span>
          ) : <span className="flex-1" />}
        </button>
        {/* Waiting on the person: the amber "Answer" says so; a badge beside it would repeat it. */}
        {needsYou && canOpen ? null : (
          <span className="ml-2 shrink-0">
            <StateBadge state={handoff.state} since={live ? entry.createdAt : null} stale={stale} />
          </span>
        )}
        {canOpen && needsYou ? (
          <button
            type="button"
            onClick={() => openThread(registryBotId!)}
            className={cn(
              "ml-1.5 inline-flex h-[22px] shrink-0 items-center gap-1 rounded-md bg-warning/[0.16] px-2 font-medium text-warning transition-colors hover:bg-warning/[0.24] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-warning/50",
              small,
            )}
            aria-label={`${name} needs you: answer it in its thread`}
          >
            <WarningCircle size={11} weight="fill" aria-hidden />
            Answer
            <ArrowSquareOut size={10} weight="bold" aria-hidden />
          </button>
        ) : canOpen ? (
          <button
            type="button"
            onClick={() => openThread(registryBotId!)}
            className="ml-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg/35 transition-colors hover:bg-fg/[0.06] hover:text-fg/75 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-fg/25"
            aria-label={`Open ${name}'s thread`}
            title="Open thread"
          >
            <ArrowSquareOut size={11} weight="regular" aria-hidden />
          </button>
        ) : null}
        <button type="button" tabIndex={-1} aria-hidden onClick={toggle} className="flex shrink-0 items-center self-stretch pl-1.5 pr-3">
          <CaretRight
            size={9}
            weight="bold"
            className={cn("text-fg/25 transition-[transform,color] group-hover:text-fg/45", open && "rotate-90")}
          />
        </button>
      </div>

      {open ? (
        <div id={panelId} className="space-y-2 border-t border-fg/[0.06] px-3 pb-2.5 pt-2">
          {call.question ? (
            <p className={cn("whitespace-pre-wrap break-words leading-[1.5] text-fg/70", small)}>{call.question}</p>
          ) : null}
          {answer ? (
            <div className="rounded-lg border border-fg/[0.07] bg-bg/40 px-3 py-2">
              <div
                className={cn(
                  "min-w-0 break-words text-fg/85",
                  long && !showsAll && "max-h-[9.5em] overflow-hidden [mask-image:linear-gradient(to_bottom,black_65%,transparent)]",
                )}
              >
                <MarkdownBlock markdown={answer} />
              </div>
              {long ? (
                <button
                  type="button"
                  aria-expanded={showsAll}
                  onClick={() => setShowsAll((value) => !value)}
                  className="mt-1 inline-flex items-center gap-1 rounded px-1 text-[length:calc(var(--chat-font-size)*11/14)] font-medium text-accent-text/85 hover:text-accent-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/40"
                >
                  <CaretDown size={10} weight="bold" className={cn("transition-transform", showsAll && "rotate-180")} aria-hidden />
                  {showsAll ? "Show less" : "Show all"}
                </button>
              ) : null}
            </div>
          ) : null}
          {note ? <p className="text-[length:calc(var(--chat-font-size)*11/14)] leading-[1.45] text-fg/45">{note}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
