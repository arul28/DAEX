import React, { useState } from "react";
import { ArrowBendDownRight, CaretRight, Waveform } from "@phosphor-icons/react";
import type { AgentChatVoiceSession } from "../../../shared/types";
import { formatCodexVoiceDuration } from "../../../shared/codexVoice";
import { CHAT_CARD_BODY_TEXT, ChatCard, ChatCardDetail, ChatCardRow, ChatCardSub, ChatCardTitle } from "./chatCardPrimitives";
import { cn } from "../ui/cn";

function endReasonLabel(session: AgentChatVoiceSession): string | null {
  switch (session.endReason) {
    case "idle_timeout":
      return "ended after 30s idle";
    case "ceiling_timeout":
      return "ended after 10m silence";
    case "system_sleep":
      return "ended on sleep or lock";
    case "voice":
      return "you asked it to end";
    default:
      return session.endedByVoice ? "you asked it to end" : null;
  }
}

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
  const endNote = endReasonLabel(session);
  if (endNote) facts.push(endNote);
  if (!facts.length && !session.error) facts.push("no requests");

  const title = session.fallbackFrom
    ? `Voice call (${session.engine === "codex" ? "Codex fallback" : "DAEX fallback"})`
    : "Voice call";

  return (
    <ChatCard skin="bordered" data-voice-session-card="">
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
        <button
          type="button"
          onClick={() => setOpen((current) => !current)}
          aria-expanded={open}
          className="block w-full min-w-0 text-left"
        >
          <ChatCardTitle>{title}</ChatCardTitle>
          <ChatCardSub className={session.error ? "text-amber-300/80" : undefined}>
            {session.error ? `${facts.join(" · ")} · ended: ${session.error}` : facts.join(" · ")}
          </ChatCardSub>
        </button>
      </ChatCardRow>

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
