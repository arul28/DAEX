import { useEffect, useState } from "react";
import {
  AndroidLogo,
  ArrowSquareOut,
  CheckCircle,
  DeviceMobile,
  Globe,
  HandGrabbing,
  HandPalm,
  HandWaving,
  Monitor,
  type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { adeCardFallbackText, type AdeCardPayload, type AdeCardToolHold } from "../../../shared/adeCard";
import { toolHoldNoun, type ToolHoldKind } from "../../../shared/types/toolHolds";
import { useTicker } from "../../lib/ticker";
import { handBackChatTool, openHeldTool, takeOverChatTool } from "../../lib/toolHoldActions";
import { noteToolHoldCard, useChatToolHolds } from "../../state/toolHoldStore";
import { showToast } from "../app/toast/toastStore";
import { holdElapsedText, useToolHoldPin } from "../terminals/ToolHoldBar";
import { cn } from "../ui/cn";
import { CHAT_CARD_BODY_TEXT, CHAT_CARD_MICRO_TEXT, CHAT_CARD_WIDTH_CLASS } from "./chatCardPrimitives";
import { useChatRuntimeScope } from "./ChatRuntimeScope";

const KIND_ICON: Record<ToolHoldKind, PhosphorIcon> = {
  browser: Globe,
  screen: Monitor,
  ios: DeviceMobile,
  android: AndroidLogo,
};

type Status = { label: string; tone: "waiting" | "held" | "done" | "warn" | "idle" };

function statusOf(hold: AdeCardToolHold): Status {
  if (hold.phase === "waiting") return { label: "Waiting for you", tone: "waiting" };
  if (hold.phase === "held") return { label: "You have control", tone: "held" };
  if (hold.endedBy === "hand-back") return { label: "Handed back", tone: "done" };
  if (hold.endedBy === "timeout") return { label: "Timed out", tone: "warn" };
  return { label: "Back with the agent", tone: "idle" };
}

const TONE_CLASS: Record<Status["tone"], string> = {
  waiting: "border-amber-300/35 bg-amber-300/[0.10] text-amber-200",
  held: "border-[color:color-mix(in_srgb,var(--chat-accent)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--chat-accent)_14%,transparent)] text-[color:var(--chat-accent)]",
  done: "border-emerald-300/30 bg-emerald-300/[0.08] text-emerald-200",
  warn: "border-amber-300/30 bg-amber-300/[0.08] text-amber-200",
  idle: "border-fg/[0.10] bg-fg/[0.04] text-fg/55",
};

const FRAME_CLASS: Record<Status["tone"], string> = {
  waiting: "border-amber-300/30 bg-[linear-gradient(135deg,rgb(252_211_77/0.07),transparent_60%)]",
  held: "border-[color:color-mix(in_srgb,var(--chat-accent)_40%,transparent)] bg-[linear-gradient(135deg,color-mix(in_srgb,var(--chat-accent)_9%,transparent),transparent_60%)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--chat-accent)_8%,transparent)]",
  done: "border-fg/[0.08] bg-fg/[0.025]",
  warn: "border-amber-300/20 bg-fg/[0.025]",
  idle: "border-fg/[0.08] bg-fg/[0.025]",
};

/**
 * A chat's tool in a person's hands, in the chat itself (`tool_handoff`, and
 * the browser's `browser_login_handoff`): which tool, why, for how long, and
 * the one press that matters right now — Take over while the agent waits,
 * Done — hand back while the person has it. Every chat surface renders this
 * row (Work, Chats, scouts), so the ask is where the person is looking, not
 * three clicks into a side panel.
 */
export function ToolHandoffCard({ card, sessionId }: { card: AdeCardPayload; sessionId: string | null }) {
  const scope = useChatRuntimeScope();
  const pin = useToolHoldPin(scope.pin);
  const hold = card.toolHold ?? null;
  const chatSessionId = sessionId ?? scope.sessionId;
  const liveHolds = useChatToolHolds(chatSessionId);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"take" | "back" | null>(null);
  const isBrowserSignIn = card.variant === "browser_login_handoff";

  // The card is a feed of the store: every surface, the web client included, hears a hold through it.
  useEffect(() => {
    if (!hold || !chatSessionId || isBrowserSignIn) return;
    noteToolHoldCard(chatSessionId, hold);
  }, [chatSessionId, hold, isBrowserSignIn]);

  // A live card whose hold the brain says has ended (a newer read) shows as ended, not stuck live.
  const brainHold = hold && !isBrowserSignIn ? liveHolds.get(hold.kind) : undefined;
  const effective: AdeCardToolHold | null = hold
    ? hold.phase !== "ended" && brainHold && brainHold.holdId === hold.holdId
      ? { ...hold, phase: brainHold.phase, takenAt: brainHold.takenAt, expiresAt: brainHold.expiresAt }
      : hold
    : null;
  const live = card.state === "live" && effective?.phase !== "ended";
  const nowMs = useTicker(1_000, live);

  if (!effective) {
    return (
      <div className={cn("rounded-[10px] border border-fg/[0.08] bg-fg/[0.025] px-3 py-2 text-fg/62", CHAT_CARD_WIDTH_CLASS, CHAT_CARD_BODY_TEXT)}>
        {adeCardFallbackText(card)}
      </div>
    );
  }

  const status = card.state === "terminal" ? statusOf({ ...effective, phase: "ended" }) : statusOf(effective);
  const noun = toolHoldNoun(effective.kind);
  const Icon = KIND_ICON[effective.kind];
  const canAct = Boolean(chatSessionId);

  const open = () => {
    if (chatSessionId) openHeldTool(chatSessionId, effective.kind, effective.laneId);
  };

  const takeOver = () => {
    if (!chatSessionId) return;
    setBusy("take");
    openHeldTool(chatSessionId, effective.kind, effective.laneId);
    void takeOverChatTool({ chatSessionId, kind: effective.kind, laneId: effective.laneId, pin })
      .then((taken) => {
        if (!taken) showToast({ tone: "warning", title: "Couldn't take over", message: "The computer that runs this chat isn't connected.", report: false });
      })
      .catch((error: unknown) => {
        showToast({ tone: "error", title: "Couldn't take over", message: error instanceof Error ? error.message : String(error), report: false });
      })
      .finally(() => setBusy(null));
  };

  const handBack = () => {
    if (!chatSessionId) return;
    const text = note.trim() || null;
    setBusy("back");
    const done = isBrowserSignIn
      ? handBackBrowserSignIn(effective.tabId ?? null)
      : handBackChatTool({ chatSessionId, kind: effective.kind, note: text, pin }).then(() => undefined);
    void done
      .then(() => setNote(""))
      .catch((error: unknown) => {
        showToast({ tone: "error", title: "Couldn't hand it back", message: error instanceof Error ? error.message : String(error), report: false });
      })
      .finally(() => setBusy(null));
  };

  const elapsedSince = effective.phase === "held" ? effective.takenAt ?? effective.startedAt : effective.startedAt;
  const subtitle = card.subtitle?.trim() || null;
  const endedNote = effective.note ?? null;

  return (
    <div
      className={cn("rounded-[12px] border px-3.5 py-3", CHAT_CARD_WIDTH_CLASS, FRAME_CLASS[status.tone])}
      data-testid="tool-handoff-card"
      data-hold-phase={card.state === "terminal" ? "ended" : effective.phase}
      role={live ? "status" : undefined}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span
          className={cn(
            "mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-[9px] border",
            status.tone === "held" ? TONE_CLASS.held : status.tone === "waiting" ? TONE_CLASS.waiting : "border-fg/[0.08] bg-fg/[0.04] text-fg/55",
          )}
          aria-hidden="true"
        >
          {status.tone === "done" ? <CheckCircle size={17} weight="fill" /> : <Icon size={17} weight="duotone" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 py-px font-sans font-semibold", CHAT_CARD_MICRO_TEXT, TONE_CLASS[status.tone])}>
              {live ? (
                <span aria-hidden="true" className="relative inline-flex h-1.5 w-1.5">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-current opacity-60 motion-safe:animate-ping" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-current" />
                </span>
              ) : null}
              {status.label}
            </span>
            <span className={cn("font-sans uppercase tracking-[0.06em] text-fg/40", CHAT_CARD_MICRO_TEXT)}>{noun}</span>
            {live ? (
              <span className={cn("ml-auto font-mono tabular-nums text-fg/50", CHAT_CARD_MICRO_TEXT)} title={effective.phase === "held" ? "How long you've had it" : "How long the agent has waited"}>
                {holdElapsedText(elapsedSince, nowMs)}
              </span>
            ) : null}
          </div>
          <div className="mt-1.5 font-sans text-[length:calc(var(--chat-font-size)*12.5/14)] font-semibold leading-snug text-fg/90">
            {card.title}
          </div>
          {subtitle ? <div className={cn("mt-0.5 leading-snug text-fg/55", CHAT_CARD_BODY_TEXT)}>{subtitle}</div> : null}
          {endedNote ? (
            <div className={cn("mt-2 rounded-[8px] border border-fg/[0.07] bg-fg/[0.03] px-2.5 py-1.5 italic text-fg/70", CHAT_CARD_BODY_TEXT)}>
              “{endedNote}”
            </div>
          ) : null}

          {live && canAct ? (
            effective.phase === "waiting" ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={takeOver}
                  disabled={busy != null}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-amber-300 px-3 font-sans text-[12.5px] font-semibold text-black shadow-sm transition-[filter] duration-[120ms] hover:brightness-110 disabled:opacity-60"
                  data-testid="tool-handoff-take-over"
                >
                  <HandGrabbing size={14} weight="fill" aria-hidden="true" />
                  Take over
                </button>
                <span className={cn("text-fg/45", CHAT_CARD_MICRO_TEXT)}>
                  Opens the live {noun}. The agent stays paused until you hand it back.
                </span>
              </div>
            ) : (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={open}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-fg/[0.10] bg-fg/[0.04] px-2.5 font-sans text-[12px] font-semibold text-fg/75 transition-colors hover:text-fg"
                  data-testid="tool-handoff-open"
                >
                  <ArrowSquareOut size={13} weight="bold" aria-hidden="true" />
                  Open {noun}
                </button>
                {!isBrowserSignIn ? (
                  <input
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        handBack();
                      }
                    }}
                    maxLength={500}
                    placeholder="Note for the agent (optional)"
                    aria-label="Note for the agent"
                    className="h-8 min-w-[10rem] flex-1 rounded-[8px] border border-fg/[0.10] bg-bg/50 px-2.5 font-sans text-[12px] text-fg placeholder:text-fg/38 focus:border-[color:var(--chat-accent)] focus:outline-none"
                    data-testid="tool-handoff-note"
                  />
                ) : null}
                <button
                  type="button"
                  onClick={handBack}
                  disabled={busy != null}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[color:var(--chat-accent)] px-3 font-sans text-[12.5px] font-semibold text-white shadow-sm transition-[filter] duration-[120ms] hover:brightness-110 disabled:opacity-60"
                  data-testid="tool-handoff-hand-back"
                >
                  <HandPalm size={14} weight="fill" aria-hidden="true" />
                  Done — hand back
                </button>
              </div>
            )
          ) : null}
          {live && !canAct ? (
            <div className={cn("mt-2 flex items-center gap-1.5 text-fg/45", CHAT_CARD_MICRO_TEXT)}>
              <HandWaving size={12} weight="fill" aria-hidden="true" />
              Open this chat to take over.
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * The browser's own sign-in hand back: the tab is this desktop's, so the call
 * is local (`builtInBrowser.endHandoff`), the same one the browser pane's Hand
 * back makes. A personal chat's tab lives in the personal collection.
 */
async function handBackBrowserSignIn(tabId: string | null): Promise<void> {
  const api = window.ade?.builtInBrowser;
  if (!api?.endHandoff || !tabId) throw new Error("Hand it back from the browser pane on the computer that has the tab.");
  try {
    await api.endHandoff({ tabId, endedBy: "human" });
  } catch {
    await api.endHandoff({ tabId, endedBy: "human", tabCollection: "personal" });
  }
}
