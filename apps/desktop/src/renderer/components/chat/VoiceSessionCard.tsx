import React, { useState } from "react";
import { ArrowBendDownRight, CaretRight, Waveform } from "@phosphor-icons/react";
import type { AgentChatVoiceSession } from "../../../shared/types";
import { formatCodexVoiceDuration, formatVoiceEndReason } from "../../../shared/codexVoice";
import { CHAT_CARD_BODY_TEXT, ChatCard, ChatCardDetail, ChatCardRow, ChatCardSub, ChatCardTitle } from "./chatCardPrimitives";
import { cn } from "../ui/cn";

/**
 * What a finished voice call leaves in the chat.
 *
 * Keeps the main chat thread spotless: one compact `ChatCard` showing call
 * duration, quick lookups run, handoffs to the backing agent, and end reason,
 * with both lookups and transcript expanding neatly underneath.
 */
export function VoiceSessionCard({ session }: { session: AgentChatVoiceSession }) {
  const [open, setOpen] = useState(false);

  const lookups = session.lookups ?? [];
  const facts: string[] = [];
  if (lookups.length) facts.push(`${lookups.length} ${lookups.length === 1 ? "lookup" : "lookups"}`);
  else if (session.requests) facts.push(`${session.requests} ${session.requests === 1 ? "request" : "requests"}`);
  if (session.handoffs) facts.push(`${session.handoffs} handed to agent`);
  const endNote = formatVoiceEndReason(session.endReason, session.endedByVoice);
  if (endNote) facts.push(endNote);
  if (!facts.length && !session.error) facts.push("no requests");

  const title = session.fallbackFrom
    ? `Voice call (${session.engine === "codex" ? "ChatGPT backend" : "Gemini backend"})`
    : "Voice call";

  return (
    <ChatCard skin="bordered" data-voice-session-card="">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className="block w-full min-w-0 rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-fg/40"
      >
        <ChatCardRow
          tone="neutral"
          icon={Waveform}
          meta={formatCodexVoiceDuration(session.durationMs)}
          action={(
            <CaretRight
              size={11}
              aria-hidden
              className={cn("text-fg/35 transition-transform", open && "rotate-90")}
            />
          )}
        >
          <ChatCardTitle>{title}</ChatCardTitle>
          <ChatCardSub className={session.error ? "text-amber-300/80" : undefined}>
            {session.error
              ? (facts.length ? `${facts.join(" · ")} · ended: ${session.error}` : `ended: ${session.error}`)
              : facts.join(" · ")}
          </ChatCardSub>
        </ChatCardRow>
      </button>

      {open ? (
        <ChatCardDetail>
          {lookups.length ? (
            <div className="mb-2 border-b border-fg/[0.06] pb-2">
              {lookups.map((item) => (
                <div
                  key={item.id}
                  className={cn("flex items-center gap-1.5 py-[2px] text-fg/60", CHAT_CARD_BODY_TEXT)}
                >
                  <ArrowBendDownRight size={10} className="shrink-0 text-fg/30" aria-hidden />
                  <span className={cn("truncate", item.ok ? "text-fg/72" : "text-amber-300/75")}>
                    {item.label}
                  </span>
                  {item.detail ? (
                    <>
                      <span className="text-fg/25">·</span>
                      <span className="truncate text-fg/45">{item.detail}</span>
                    </>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {session.transcript.length ? session.transcript.map((line, index) => (
            <div
              key={`${line.role}-${index}`}
              className={cn("grid grid-cols-[34px_minmax(0,1fr)] gap-2 py-[3px]", CHAT_CARD_BODY_TEXT)}
            >
              <span className={cn(
                "pt-[1px] text-[length:calc(var(--chat-font-size)*9/14)] font-bold uppercase tracking-[0.14em]",
                line.role === "user" ? "text-fg/35" : "text-[color:color-mix(in_srgb,var(--chat-accent)_75%,transparent)]",
              )}>
                {line.role === "user" ? "You" : "Voice"}
              </span>
              <span className={cn("min-w-0", line.role === "user" ? "text-fg/55" : "text-fg/80")}>
                {line.text}
              </span>
            </div>
          )) : !lookups.length ? (
            <div className={cn("py-[3px] text-fg/45", CHAT_CARD_BODY_TEXT)}>Nothing was said.</div>
          ) : null}
        </ChatCardDetail>
      ) : null}
    </ChatCard>
  );
}
