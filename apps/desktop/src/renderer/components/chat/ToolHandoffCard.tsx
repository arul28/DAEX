import { useEffect, useRef, useState } from "react";
import {
  AndroidLogo,
  ArrowSquareOut,
  CheckCircle,
  DeviceMobile,
  Globe,
  HandGrabbing,
  HandWaving,
  Monitor,
  type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { adeCardFallbackText, type AdeCardPayload, type AdeCardToolHold } from "../../../shared/adeCard";
import { toolHoldNoun, toolHoldTitleNoun, type ToolHoldKind } from "../../../shared/types/toolHolds";
import type { AgentChatEventEnvelope, OpenProjectBinding } from "../../../shared/types";
import { rootAppStoreApi } from "../../state/appStore";
import { collectOpenProjectBindings } from "../../lib/chatMachineRouting";
import { useTicker } from "../../lib/ticker";
import { handBackChatTool, openHeldTool, takeOverChatTool } from "../../lib/toolHoldActions";
import { ipcErrorMessage } from "../../lib/format";
import { noteToolHold, noteToolHoldCard, noteToolHoldEnded, useChatToolHolds } from "../../state/toolHoldStore";
import { showToast } from "../app/toast/toastStore";
import { HandBackNote, formatHoldDuration, holdElapsedText, useToolHoldPin } from "../terminals/toolHoldUi";
import { cn } from "../ui/cn";
import { CHAT_CARD_BODY_TEXT, CHAT_CARD_MICRO_TEXT, CHAT_CARD_WIDTH_CLASS } from "./chatCardPrimitives";
import { useChatRuntimeScope } from "./ChatRuntimeScope";

const KIND_ICON: Record<ToolHoldKind, PhosphorIcon> = {
  browser: Globe,
  screen: Monitor,
  ios: DeviceMobile,
  android: AndroidLogo,
};

const WAITING_TILE_CLASS = "border-amber-300/35 bg-amber-300/[0.10] text-amber-200";
const WAITING_FRAME_CLASS = "border-amber-300/30 bg-[linear-gradient(135deg,rgb(252_211_77/0.07),transparent_60%)]";
const HELD_TILE_CLASS = "border-[color:color-mix(in_srgb,var(--chat-accent)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--chat-accent)_14%,transparent)] text-[color:var(--chat-accent)]";
const HELD_FRAME_CLASS = "border-[color:color-mix(in_srgb,var(--chat-accent)_40%,transparent)] bg-[linear-gradient(135deg,color-mix(in_srgb,var(--chat-accent)_9%,transparent),transparent_60%)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--chat-accent)_8%,transparent)]";

/** A live card's hold as the brain knows it now: gone (ended), moved on (its phase), or as the card says. */
function effectiveHold(hold: AdeCardToolHold, goneHoldId: string | null, brainHold: { holdId: string; phase: "waiting" | "held"; takenAt: string | null; expiresAt: string } | undefined): AdeCardToolHold {
  if (hold.phase === "ended") return hold;
  if (goneHoldId === hold.holdId) return { ...hold, phase: "ended", endedBy: "released" };
  // A sign-in's tab goes back at its time limit, also when no card said so.
  if (hold.tabId != null && Date.parse(hold.expiresAt) <= Date.now()) return { ...hold, phase: "ended", endedBy: "timeout" };
  if (brainHold?.holdId === hold.holdId) return { ...hold, phase: brainHold.phase, takenAt: brainHold.takenAt, expiresAt: brainHold.expiresAt };
  return hold;
}

/** The receipt's words for how the tool went back. */
function endedText(noun: string, endedBy: AdeCardToolHold["endedBy"]): string {
  if (endedBy === "timeout") return `${noun} went back to the agent: nobody handed it back`;
  if (endedBy === "released") return `${noun} is the agent's again`;
  return `${noun} handed back to the agent`;
}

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
  const [busy, setBusy] = useState(false);
  // A browser sign-in's tab is the desktop's own, not a hold in the brain's table.
  const isBrowserSignIn = hold?.tabId != null;

  // The card is a feed of the store: every surface, the web client included, hears a hold through it.
  useEffect(() => {
    if (!hold || !chatSessionId) return;
    noteToolHoldCard(chatSessionId, hold);
  }, [chatSessionId, hold]);

  // One read of the brain for a card that says it is live: a hold the brain
  // no longer has (it restarted, or the hold ended while nobody watched) is
  // over, so the card never offers Take over on a hold that is gone.
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [goneHoldId, setGoneHoldId] = useState<string | null>(null);
  const openHoldId = hold && hold.phase !== "ended" && card.state === "live" && !isBrowserSignIn ? hold.holdId : null;
  const openKind = hold?.kind ?? null;
  const pinKey = pin?.key ?? null;
  useEffect(() => {
    const api = window.ade?.workTools;
    if (!openHoldId || !openKind || !chatSessionId || !api?.listHolds) return undefined;
    let cancelled = false;
    void api.listHolds({ chatSessionId }, pinRef.current)
      .then((result) => {
        const holds = result?.holds;
        // Only the brain's own answer says a hold is gone; a stand-in empty list says nothing.
        if (cancelled || typeof result?.checkedAt !== "string" || !Array.isArray(holds)) return;
        // A later read (another brain, after a reconnect) that has it again takes back an earlier "gone".
        const found = holds.find((entry) => entry.holdId === openHoldId);
        if (found) {
          setGoneHoldId((gone) => (gone === openHoldId ? null : gone));
          noteToolHold(found);
          return;
        }
        setGoneHoldId(openHoldId);
        // The tool bar reads the same store: it must not offer this hold either.
        // Not remembered as ended: a read can be answered by a brain that never had it.
        noteToolHoldEnded(chatSessionId, openKind, openHoldId, { remember: false });
      })
      // Unreadable now (the brain is away): the card keeps what it says, and the next open reads again.
      .catch(() => {});
    return () => { cancelled = true; };
    // Read again when the chat's brain changes (it connected, or the chat moved).
  }, [chatSessionId, openHoldId, openKind, pinKey]);

  // A live card whose hold the brain says has ended (a newer read) shows as ended, not stuck live.
  const brainHold = hold && !isBrowserSignIn ? liveHolds.get(hold.kind) : undefined;
  const effective = hold ? effectiveHold(hold, goneHoldId, brainHold) : null;
  const live = card.state === "live" && effective?.phase !== "ended";
  const nowMs = useTicker(1_000, live);

  if (!effective) {
    return (
      <div className={cn("rounded-[10px] border border-fg/[0.08] bg-fg/[0.025] px-3 py-2 text-fg/62", CHAT_CARD_WIDTH_CLASS, CHAT_CARD_BODY_TEXT)}>
        {adeCardFallbackText(card)}
      </div>
    );
  }

  const noun = toolHoldNoun(effective.kind);
  const Icon = KIND_ICON[effective.kind];
  const canAct = Boolean(chatSessionId);

  const open = () => {
    if (!chatSessionId) return;
    openHeldTool(chatSessionId, effective.kind, effective.laneId);
    // The sign-in's own tab, not whichever one the pane last showed.
    if (isBrowserSignIn && effective.tabId) void selectBrowserSignInTab(effective.tabId);
  };

  const takeOver = () => {
    if (!chatSessionId) return;
    setBusy(true);
    openHeldTool(chatSessionId, effective.kind, effective.laneId);
    void takeOverChatTool({ chatSessionId, kind: effective.kind, laneId: effective.laneId, pin }).finally(() => setBusy(false));
  };

  const handBack = (note: string | null) => {
    if (!chatSessionId) return Promise.resolve(false);
    setBusy(true);
    const done = isBrowserSignIn
      ? handBackBrowserSignIn(effective, chatSessionId, pin)
      : handBackChatTool({ chatSessionId, kind: effective.kind, note, pin });
    return done.finally(() => setBusy(false));
  };

  const elapsedSince = effective.phase === "held" ? effective.takenAt ?? effective.startedAt : effective.startedAt;
  const endedNote = effective.note ?? null;
  const ended = card.state === "terminal" || effective.phase === "ended";
  const Noun = toolHoldTitleNoun(effective.kind);

  // Ended: a receipt in the transcript, one line — what came back, how long the person had it, their note.
  if (ended) {
    const timedOut = effective.endedBy === "timeout";
    const heldFor = typeof card.durationMs === "number" ? formatHoldDuration(card.durationMs) : null;
    const what = endedText(Noun, effective.endedBy);
    return (
      <div
        className={cn("flex min-w-0 flex-wrap items-center gap-x-2 py-0.5 font-sans text-fg/55", CHAT_CARD_WIDTH_CLASS, CHAT_CARD_BODY_TEXT)}
        data-testid="tool-handoff-card"
        data-hold-phase="ended"
        title={card.subtitle ?? undefined}
      >
        <span className={cn("inline-flex shrink-0", timedOut ? "text-amber-300/80" : "text-emerald-300/80")} aria-hidden="true">
          {timedOut ? <Icon size={14} weight="duotone" /> : <CheckCircle size={14} weight="fill" />}
        </span>
        <span className="min-w-0 text-fg/70">{what}</span>
        {heldFor ? <span className="shrink-0 font-mono text-[11px] tabular-nums text-fg/38" title="How long the person had it">{heldFor}</span> : null}
        {endedNote ? (
          <span className="min-w-0 truncate italic text-fg/62" title={endedNote}>“{endedNote}”</span>
        ) : null}
      </div>
    );
  }

  // Waiting: the agent's ask is the headline. Take over sits beside it, and
  // under it where the chat is narrow (a phone browser), so no word is cut.
  if (effective.phase === "waiting") {
    const ask = effective.reason?.trim() || card.title;
    return (
      <div
        className={cn("rounded-[12px] border py-2.5 pl-3 pr-2.5", CHAT_CARD_WIDTH_CLASS, WAITING_FRAME_CLASS)}
        data-testid="tool-handoff-card"
        data-hold-phase="waiting"
        role="status"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2.5">
          <div className="flex min-w-0 flex-[9999_1_17rem] items-center gap-3">
            <span className={cn("grid h-9 w-9 shrink-0 place-items-center rounded-[10px] border", WAITING_TILE_CLASS)} aria-hidden="true">
              <Icon size={18} weight="duotone" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="font-sans text-[length:calc(var(--chat-font-size)*14/14)] font-semibold leading-snug text-fg [overflow-wrap:anywhere]">
                {ask}
              </div>
              <div className={cn("mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 font-sans text-fg/55", CHAT_CARD_MICRO_TEXT)}>
                <span>Waiting for you on the {noun}</span>
                <span className="shrink-0 font-mono tabular-nums text-fg/45" title="How long the agent has waited">
                  {holdElapsedText(elapsedSince, nowMs)}
                </span>
              </div>
            </div>
          </div>
          {canAct ? (
            <button
              type="button"
              onClick={takeOver}
              disabled={busy}
              title={`Opens the live ${noun}. The agent stays paused until you hand it back.`}
              className="inline-flex h-9 flex-[1_0_auto] items-center justify-center gap-1.5 rounded-[9px] bg-amber-300 px-3.5 font-sans text-[13px] font-semibold text-black shadow-sm transition-[filter] duration-[120ms] hover:brightness-110 disabled:opacity-60"
              data-testid="tool-handoff-take-over"
            >
              <HandGrabbing size={15} weight="fill" aria-hidden="true" />
              Take over
            </button>
          ) : (
            <span className={cn("flex shrink-0 items-center gap-1.5 text-fg/45", CHAT_CARD_MICRO_TEXT)}>
              <HandWaving size={12} weight="fill" aria-hidden="true" />
              Open this chat to take over
            </span>
          )}
        </div>
      </div>
    );
  }

  // Held: the person has it.
  const subtitle = card.subtitle?.trim() || null;
  return (
    <div
      className={cn("rounded-[12px] border px-3.5 py-3", CHAT_CARD_WIDTH_CLASS, HELD_FRAME_CLASS)}
      data-testid="tool-handoff-card"
      data-hold-phase="held"
      role="status"
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className={cn("mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-[9px] border", HELD_TILE_CLASS)} aria-hidden="true">
          <Icon size={17} weight="duotone" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-3">
            <div className="min-w-0 flex-1 font-sans text-[length:calc(var(--chat-font-size)*14/14)] font-semibold leading-snug text-fg [overflow-wrap:anywhere]">
              {card.title}
            </div>
            <span className={cn("shrink-0 font-mono tabular-nums text-fg/50", CHAT_CARD_MICRO_TEXT)} title="How long you've had it">
              {holdElapsedText(elapsedSince, nowMs)}
            </span>
          </div>
          {subtitle ? <div className={cn("mt-0.5 leading-snug text-fg/55", CHAT_CARD_BODY_TEXT)}>{subtitle}</div> : null}
          {canAct ? (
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
              <HandBackNote
                onHandBack={handBack}
                disabled={busy}
                withNote={!isBrowserSignIn}
                size="card"
                accent="var(--chat-accent)"
                testIdPrefix="tool-handoff-hand-back"
              />
            </div>
          ) : (
            <div className={cn("mt-2 flex items-center gap-1.5 text-fg/45", CHAT_CARD_MICRO_TEXT)}>
              <HandWaving size={12} weight="fill" aria-hidden="true" />
              Open this chat to hand it back.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Bring the sign-in's tab to the front of this desktop's browser (a personal chat's lives in the personal collection). */
async function selectBrowserSignInTab(tabId: string): Promise<void> {
  const api = window.ade?.builtInBrowser;
  if (!api?.switchTab) return;
  try {
    await api.switchTab({ tabId });
  } catch {
    // Not a project tab: a personal chat's. Gone from both: the pane shows what it has.
    await api.switchTab({ tabId, tabCollection: "personal" }).catch(() => undefined);
  }
}

async function handBackBrowserSignIn(
  hold: AdeCardToolHold,
  chatSessionId: string,
  pin: OpenProjectBinding | null,
): Promise<boolean> {
  const { tabId, startedAt } = hold;
  if (!tabId) return false;
  try {
    // A remote chat may have opened the page on this desktop. The tab
    // belongs to the browser that holds it, independently of the chat pin.
    const api = window.ade?.builtInBrowser;
    if (api?.endHandoff) {
      for (const scope of [{}, { tabCollection: "personal" as const }]) {
        const status = await api.getStatus(scope).catch(() => null);
        const tab = status?.tabs.find((entry) => entry.id === tabId);
        if (!tab) continue;
        if (tab.handoff?.startedAt !== startedAt || tab.handoff.requestedByChatSessionId !== chatSessionId) {
          throw new Error("This sign-in request is no longer active.");
        }
        await api.endHandoff({ ...scope, tabId, chatSessionId, sessionId: "handoff:" + startedAt, endedBy: "human" });
        return true;
      }
    }
    // The preload forwards user input verbatim. Older hosts reject an
    // unknown event. Never use an agent action to release a sign-in.
    const send = window.ade?.workTools?.sendBrowserTabInput;
    if (send) {
      const event = { type: "handBack", startedAt, chatSessionId } as const;
      type TabInput = Parameters<typeof send>[0] | { tabId: string; chatSessionId: string; event: typeof event };
      const sendInput = send as (input: TabInput, target: OpenProjectBinding | null) => Promise<{ ok: boolean }>;
      // The chat's machine can be headless. Locate the specific tab in
      // connected project browsers, without broadcasting the release.
      if (hold.laneId) {
        const state = rootAppStoreApi.getState();
        const bindings = collectOpenProjectBindings({
          activeBinding: pin,
          remoteBindings: state.openRemoteProjectTabs,
          additionalBindings: [state.projectBinding, ...Object.values(state.crossMachineLanesByMachineId).map((row) => row.binding)],
        });
        const matches = await Promise.all(bindings.map(async (binding) => {
          const lane = await window.ade.workTools.getLaneState(hold.laneId!, binding).catch(() => null);
          return lane?.browser?.tabs.some((tab) => tab.id === tabId && tab.handoffReason) ? binding : null;
        }));
        pin = matches.find((binding) => binding != null) ?? pin;
      }
      if ((await sendInput({ tabId, chatSessionId, event }, pin)).ok) return true;
    }
    throw new Error("Open the browser pane on the computer with this tab to hand it back.");
  } catch (error) {
    showToast({ tone: "error", title: "Couldn't hand it back", message: ipcErrorMessage(error), report: false });
    return false;
  }
}

/** `sent`: the person wrote in the chat after it. */
type LatestHandoffCard = { hold: AdeCardToolHold; live: boolean; sent: boolean };

/** The newest hand-off card of each tool, and of each browser tab the agent handed over; newest first. */
export function latestHandoffCards(events: readonly AgentChatEventEnvelope[]): LatestHandoffCard[] {
  let sent = false;
  const newest = new Map<string, LatestHandoffCard>();
  for (let index = events.length - 1; index >= 0; index--) {
    const { event } = events[index]!;
    if (event.type === "user_message") sent = true;
    const hold = event.type === "ade_card" ? event.toolHold : null;
    if (event.type !== "ade_card" || !hold) continue;
    const key = hold.tabId ?? hold.kind;
    if (!newest.has(key)) newest.set(key, { hold, live: event.state === "live", sent });
  }
  return [...newest.values()];
}

/** Only a message after a live card offers the button. Text never releases a tab. */
export function browserHandBackPrompt(cards: readonly LatestHandoffCard[]): AdeCardToolHold | null {
  return cards.find(({ hold, live, sent }) => sent && live && hold.tabId != null && hold.phase === "held")?.hold ?? null;
}

/**
 * Tells the store what the chat's hand-off cards say when they are not on
 * screen: a chat opens with its saved copy, so a card can end after newer
 * messages pushed it out of view. A live hold is the brain's to say
 * (`listHolds`), except a sign-in, which only its card tells.
 */
export function useHandoffCardFeed(chatSessionId: string | null, cards: readonly LatestHandoffCard[]): void {
  useEffect(() => {
    if (!chatSessionId) return;
    for (const { hold } of [...cards].reverse()) {
      if (hold.tabId != null || hold.phase === "ended") noteToolHoldCard(chatSessionId, hold);
    }
  }, [cards, chatSessionId]);
}

export function BrowserHandBackBanner({ hold, sessionId, pin: fallback }: {
  hold: AdeCardToolHold;
  sessionId: string;
  pin: OpenProjectBinding | null;
}) {
  const pin = useToolHoldPin(fallback);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const now = useTicker(1_000, !done);
  if (done || Date.parse(hold.expiresAt) <= now) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm">
      <span className="min-w-0 flex-1 truncate" title={hold.reason ?? undefined}>
        The agent is waiting for you{hold.reason ? " · " + hold.reason : ""}
      </span>
      <button
        type="button"
        className="rounded-md bg-amber-300 px-3 py-1.5 font-medium text-black hover:bg-amber-200 disabled:opacity-60"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setDone(await handBackBrowserSignIn(hold, sessionId, pin));
          setBusy(false);
        }}
      >
        Hand back browser tab
      </button>
    </div>
  );
}
