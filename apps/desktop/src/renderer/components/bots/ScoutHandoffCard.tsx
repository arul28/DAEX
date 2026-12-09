import React, { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowSquareOut, CaretDown, CaretRight, CheckCircle, Hourglass, Prohibit, WarningCircle } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { normalizeBotLook } from "../../../shared/botRegistry";
import {
  readScoutAskCall,
  scoutAskHandoff,
  type ScoutAskReply,
  type ScoutHandoffState,
} from "../../../shared/chatHandoff";
import { isBotId } from "../../../shared/types/bots";
import { useBot, useBotsLoad } from "../../state/botsStore";
import { subscribeToTicker } from "../../lib/ticker";
import { cn } from "../ui/cn";
import { BotAvatar } from "./avatar/BotAvatar";
import { rememberHandoffReturn } from "./handoffReturn";
import type { ChatWorkLogEntry } from "../chat/chatTranscriptRows";
import { ctoToolBaseName } from "../chat/cto/ctoToolWords";
import { MarkdownBlock } from "../chat/chatMarkdownBlock";

/**
 * The replies the open transcript holds, by request id (`readScoutAskReplies`),
 * and the thread the transcript is (for the way back). Given by the message
 * list; a card outside one reads no reply and offers no way back.
 */
export type ScoutHandoffContextValue = {
  replies: ReadonlyMap<string, ScoutAskReply>;
  sessionId: string | null;
  laneId: string | null;
  /** The thread's name, for "Back to …". */
  title: string | null;
};

const EMPTY_REPLIES: ReadonlyMap<string, ScoutAskReply> = new Map();
export const ScoutHandoffContext = createContext<ScoutHandoffContextValue>({
  replies: EMPTY_REPLIES,
  sessionId: null,
  laneId: null,
  title: null,
});

/** The ask entries of a tool group, in order. */
export function scoutAskEntries(entries: readonly ChatWorkLogEntry[]): ChatWorkLogEntry[] {
  return entries.filter((entry) => entry.entryKind === "tool"
    && Boolean(entry.toolName)
    && (ctoToolBaseName(entry.toolName, entry.mcp?.tool ?? null) === "askBot"
      || ctoToolBaseName(entry.toolName, entry.mcp?.tool ?? null) === "bots_ask"));
}

export function hasScoutAskEntries(entries: readonly ChatWorkLogEntry[]): boolean {
  return entries.some((entry) => entry.entryKind === "tool"
    && Boolean(entry.toolName)
    && (ctoToolBaseName(entry.toolName, entry.mcp?.tool ?? null) === "askBot"
      || ctoToolBaseName(entry.toolName, entry.mcp?.tool ?? null) === "bots_ask"));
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

const STATE_WORDS: Record<ScoutHandoffState, string> = {
  sending: "Sending…",
  waking: "Waking…",
  working: "Working…",
  needs_you: "Needs you",
  replied: "Replied",
  no_reply: "No reply",
  failed: "Couldn't answer",
  not_sent: "Not sent",
};

const LIVE_STATES: ReadonlySet<ScoutHandoffState> = new Set(["sending", "waking", "working", "needs_you"]);

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d`;
}

/** Elapsed time written straight to the node on the shared one-second timer: no re-render per tick. */
function Elapsed({ sinceIso }: { sinceIso: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const since = Date.parse(sinceIso);
    if (!Number.isFinite(since)) return undefined;
    const paint = () => {
      if (ref.current) ref.current.textContent = formatElapsed(Date.now() - since);
    };
    paint();
    return subscribeToTicker(1000, paint);
  }, [sinceIso]);
  return <span ref={ref} className="tabular-nums" />;
}

function StateBadge({ state, since, stale = false }: { state: ScoutHandoffState; since: string | null; stale?: boolean }) {
  const live = LIVE_STATES.has(state) && state !== "needs_you" && !stale;
  const tone = state === "needs_you"
    ? "border-warning/35 bg-warning/[0.12] text-warning"
    : state === "replied"
      ? "border-success/25 bg-success/[0.08] text-success"
      : state === "failed" || state === "not_sent"
        ? "border-error/25 bg-error/[0.07] text-error"
        : live
          ? "border-accent/25 bg-accent/[0.08] text-accent-text"
          : "border-fg/[0.10] bg-fg/[0.04] text-fg/55";
  const Glyph = state === "replied"
    ? CheckCircle
    : state === "needs_you"
      ? WarningCircle
      : state === "failed"
        ? WarningCircle
        : state === "not_sent"
          ? Prohibit
          : state === "no_reply"
            ? Hourglass
            : null;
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
      <span>{stale && LIVE_STATES.has(state) ? "No answer yet" : STATE_WORDS[state]}</span>
      {live && since ? (
        <>
          <span className="opacity-50" aria-hidden>·</span>
          <Elapsed sinceIso={since} />
        </>
      ) : null}
    </span>
  );
}

/** Opens a scout's thread and keeps the way back to the one the person was reading. */
export function useOpenScoutThread(): (botId: string) => void {
  const navigate = useNavigate();
  const location = useLocation();
  const thread = useContext(ScoutHandoffContext);
  return useCallback((botId: string) => {
    if (!isBotId(botId)) return;
    // `botPath` (BotsPage), spelled here so a chat transcript never loads the Scouts page.
    const target = `/bots/${encodeURIComponent(botId)}`;
    const here = `${location.pathname}${location.search}`;
    if (here !== target) {
      rememberHandoffReturn({
        label: thread.title?.trim() || "the chat",
        path: here,
        sessionId: location.pathname.startsWith("/bots") ? null : thread.sessionId,
        laneId: thread.laneId,
        openedPath: target,
      });
    }
    navigate(target);
  }, [location.pathname, location.search, navigate, thread.laneId, thread.sessionId, thread.title]);
}

const ANSWER_PREVIEW_CHARS = 420;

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
  const registryBotId = call?.botId && isBotId(call.botId) ? call.botId : null;
  const bot = useBot(registryBotId);
  const { load } = useBotsLoad();
  const openThread = useOpenScoutThread();
  const [open, setOpen] = useState(false);
  const [showsAll, setShowsAll] = useState(false);
  const panelId = useId();
  if (!call) return null;

  const reply = call.requestId ? replies.get(call.requestId) ?? null : null;
  const status = bot?.status ?? null;
  // A scout the registry no longer has (deleted, or another account's): no thread to open.
  const gone = Boolean(registryBotId) && load === "ready" && !bot;
  const asked = scoutAskHandoff(
    call,
    entry.status === "running",
    reply,
    status ? { working: status.working, needsYou: status.needsYou, activity: status.activity } : null,
  );
  // A deleted scout will not answer an ask still waiting.
  const handoff = gone && LIVE_STATES.has(asked.state) ? { ...asked, state: "no_reply" as const } : asked;
  const askedAt = Date.parse(entry.createdAt ?? "");
  const stale = handoff.state !== "needs_you" && Number.isFinite(askedAt) && Date.now() - askedAt > STALE_ASK_MS;
  const name = bot?.name ?? call.botName ?? (call.botRef && !isBotId(call.botRef) ? call.botRef : null) ?? `a ${BRAND.BOT_NOUN}`;
  const canOpen = Boolean(registryBotId) && !gone;
  const look = bot?.look ?? normalizeBotLook(null, registryBotId ?? call.botRef ?? "scout");
  const live = LIVE_STATES.has(handoff.state) && !stale;
  const needsYou = handoff.state === "needs_you";
  const answer = handoff.state === "replied" ? handoff.answer ?? "" : "";
  const long = answer.length > ANSWER_PREVIEW_CHARS || answer.split("\n").length > 6;
  const note = gone
    ? `This ${BRAND.BOT_NOUN} is no longer on your account.`
    : needsYou
      ? `${name} is waiting on you; it answers once you reply in its thread.`
      : handoff.state === "working" && handoff.activity
        ? `Now: ${handoff.activity}`
        : handoff.state === "waking"
          ? `Its ${BRAND.NAME} Cloud computer is waking; the answer comes back here.`
          : handoff.state === "working" || handoff.state === "sending"
            ? (handoff.reason ?? "The answer comes back into this chat.")
            : handoff.state === "no_reply"
              ? "It finished its turn without a reply."
              : handoff.reason;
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
          aria-label={`Asked ${name}: ${call.question} (${STATE_WORDS[handoff.state]})`}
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
