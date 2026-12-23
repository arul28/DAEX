import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { ChatCircle, X } from "@phosphor-icons/react";
import type { CloudScoutTexts } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { SCOUT_TEXTING_ASK } from "../../../shared/scoutTexting";
import { newClientSendId } from "../../../shared/adeCloud/chatQueue";
import type { BotSummary } from "../../../shared/types/bots";
import { runAccountCall, useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";
import { useBot } from "../../state/botsStore";
import { CTO_SETTINGS_GROUP } from "../cto/ctoSettingsUi";
import { ModernRow, ModernRows, ModernSection } from "../settings/primitives";
import { confirmDialog } from "../ui/dialog/confirm";
import type { MachineBoundAgentChatApi } from "../chat/agentChatApi";
import { BotAvatar } from "./avatar/BotAvatar";
import { botContactPhoto } from "./botContactPhoto";
import { BubbleTail, TextingSky } from "./textingScene";

/**
 * Texting a scout from the phone's Messages app (docs/features/bots, "Texting
 * a scout"). Setup happens in the scout's chat: every button here asks the
 * scout, and it raises the card (`chat/ScoutTextingCard.tsx`). The account
 * server decides what this account sees: `hidden` (no spot left, or not
 * offered) draws nothing at all.
 */

type Shown = Exclude<CloudScoutTexts, { state: "hidden" }>;

export type ScoutTextsView = { texts: Shown; onChange: (next: CloudScoutTexts) => void };

const PENDING_REREAD_MS = 3_000;

/** What this account sees, `hidden` too; null until read. While the first text is awaited it reads again every 3 s. */
export function useScoutTextsState(active: boolean): { texts: CloudScoutTexts | null; error: string | null; onChange: (next: CloudScoutTexts) => void } {
  const { state, retry } = useAdeCloudAccountRead(active ? { call: "scoutTexts" as const } : null);
  const [changed, setChanged] = useState<CloudScoutTexts | null>(null);
  // A newer read replaces what the last change answered.
  useEffect(() => { if (state.status === "ready") setChanged(null); }, [state]);
  const texts = changed ?? state.data;
  const waiting = active && texts?.state === "pending";
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = window.setInterval(() => { if (!document.hidden) retry(); }, PENDING_REREAD_MS);
    return () => window.clearInterval(timer);
  }, [retry, waiting]);
  const error = texts ? null
    : state.status === "failed" ? state.message
      : state.status === "unsupported" ? `Update ${BRAND.NAME} to text a ${BRAND.BOT_NOUN}.` : null;
  return { texts, error, onChange: setChanged };
}

/** The same, or null when there is nothing to show. */
export function useScoutTexts(active: boolean): ScoutTextsView | null {
  const { texts, onChange } = useScoutTextsState(active);
  return useMemo(() => (texts && texts.state !== "hidden" ? { texts, onChange } : null), [onChange, texts]);
}

/** One change to texting (set up, switch, turn off): its answer goes to `onChange`, a refusal is a sentence. */
export function useScoutTextsChange(onChange: (next: CloudScoutTexts) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (work: () => Promise<{ ok: true; result: CloudScoutTexts | null } | { ok: false; message: string } | null>) => {
    setBusy(true);
    setError(null);
    const answer = await work();
    setBusy(false);
    if (answer?.ok && answer.result) onChange(answer.result);
    else setError(answer && !answer.ok ? answer.message : `Update ${BRAND.NAME} to text a ${BRAND.BOT_NOUN}.`);
  }, [onChange]);
  /** `phone` null moves texting to this scout and keeps the number. */
  const setUp = useCallback((bot: Pick<BotSummary, "id" | "name" | "look">, phone: string | null) => run(async () => runAccountCall({
    call: "setUpScoutTexts",
    botId: bot.id,
    name: bot.name,
    photo: await botContactPhoto(bot.look),
    ...(phone ? { phone } : {}),
  })), [run]);
  const turnOff = useCallback(() => run(() => runAccountCall({ call: "turnOffScoutTexts" })), [run]);
  return { busy, error, clearError: useCallback(() => setError(null), []), setUp, turnOff };
}

/* ── Asking the scout ── */

/** Asks this page's scout, in its chat, to set texting up. Rejects with a sentence when it couldn't be sent. */
export const ScoutTextingAskContext = createContext<{ run: (() => Promise<void>) | null; /** Why it can't be set up now, in a few words. */ blocked: string | null }>({ run: null, blocked: null });

/** The person's own message: it starts a turn, or joins the one that is running. */
export async function askScoutForTexting(agentChat: MachineBoundAgentChatApi, sessionId: string): Promise<void> {
  const chat = agentChat as unknown as { send: (args: object) => Promise<void>; steer: (args: object) => Promise<unknown> };
  try {
    await chat.send({ sessionId, text: SCOUT_TEXTING_ASK, clientSendId: newClientSendId() });
  } catch (error) {
    if (!/already active/i.test(error instanceof Error ? error.message : "")) throw error;
    await chat.steer({ sessionId, text: SCOUT_TEXTING_ASK });
  }
}

function useAskForTexting(onAsked?: () => void) {
  const { run: ask, blocked } = useContext(ScoutTextingAskContext);
  const [state, setState] = useState<"idle" | "asking" | "asked">("idle");
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async () => {
    if (!ask) return;
    setState("asking");
    setError(null);
    try {
      await ask();
      setState("asked");
      onAsked?.();
    } catch (failure) {
      setState("idle");
      setError(failure instanceof Error && failure.message ? failure.message : "Couldn't send that. Try again.");
    }
  }, [ask, onAsked]);
  return { canAsk: ask !== null, blocked, state, error, run };
}

const NOTE_DISMISSED_KEY = "ade.scouts.textingNote.dismissed";

function noteDismissed(): boolean {
  try { return window.localStorage.getItem(NOTE_DISMISSED_KEY) === "1"; } catch { return false; }
}

/** The one-time note at the top of a scout's panel, until texting is on or it is closed. */
export function TextingNote({ bot, onAsked }: { bot: BotSummary; /** The scout was asked: a panel that covers the chat closes. */ onAsked?: () => void }) {
  const [dismissed, setDismissed] = useState(noteDismissed);
  const { canAsk, state, error, run } = useAskForTexting(onAsked);
  const view = useScoutTexts(!dismissed && canAsk && state !== "asked");
  if (dismissed || !canAsk || state === "asked" || view?.texts.state !== "off") return null;
  const dismiss = () => {
    try { window.localStorage.setItem(NOTE_DISMISSED_KEY, "1"); } catch { /* It closes for this visit. */ }
    setDismissed(true);
  };
  return (
    <section className="ade-bot-lock" aria-label="Texting" data-testid="bot-texting-note">
      <TextingSky />
      <button type="button" className="ade-bot-lock-close" aria-label="Close" title="Close" onClick={dismiss} data-testid="bot-texting-note-close"><X size={11} weight="bold" /></button>
      <LockClock />
      <button type="button" className="ade-bot-lock-open" disabled={state === "asking"} onClick={() => void run()} data-testid="bot-texting-note-ask" title={`Asks ${bot.name} in the chat`}>
        <span className="ade-bot-lock-push">
          <span className="ade-bot-lock-face"><BotAvatar look={bot.look} size={38} playbackGroup="bot-lock" /><i><ChatCircle size={10} weight="fill" /></i></span>
          <span className="ade-bot-lock-words"><b>{bot.name}</b><span>I'm on iMessage now!</span></span>
          <time>now</time>
        </span>
        <span className="ade-txt-bubble ade-bot-lock-reply" data-from="me">{state === "asking" ? "Sending…" : "Set it up"}<BubbleTail /></span>
      </button>
      {error ? <p role="alert" className="ade-bot-lock-error">{error}</p> : null}
    </section>
  );
}

const clock = () => new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).replace(/\s?[AP]M$/i, "");

/** The time on the note's lock screen: the real one. */
function LockClock() {
  const [now, setNow] = useState(clock);
  useEffect(() => {
    const timer = window.setTimeout(() => setNow(clock()), 60_000 - (Date.now() % 60_000) + 50);
    return () => window.clearTimeout(timer);
  }, [now]);
  return <span className="ade-bot-lock-clock" aria-hidden>{now}</span>;
}

/** A US number shaped as it is typed; anything with a country code, and every deletion, is left alone. */
export function typedNumber(before: string, next: string): string {
  const digits = next.replace(/\D/g, "");
  if (next.length < before.length || next.trimStart().startsWith("+") || digits.length < 4 || digits.length > 10) return next;
  return digits.length < 7 ? `(${digits.slice(0, 3)}) ${digits.slice(3)}` : `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

/** `+14155550142` as `+1 (415) 555-0142`; any other country as it is. */
export function shownNumber(number: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(number);
  return us ? `+1 (${us[1]}) ${us[2]}-${us[3]}` : number;
}

export const onIphone = (): boolean => typeof navigator !== "undefined" && /iPhone|iPad|iPod/.test(navigator.userAgent);

/** Settings > Texting: what is on and turning it off. Setting up goes to the chat. */
export function TextingSection({ bot, view }: { bot: BotSummary; view: ScoutTextsView }) {
  const { texts, onChange } = view;
  const { busy, error, setUp, turnOff } = useScoutTextsChange(onChange);
  const ask = useAskForTexting();
  const textedId = texts.state === "on" || texts.state === "pending" ? texts.botId : null;
  const textedName = useBot(textedId)?.name ?? `another ${BRAND.BOT_NOUN}`;
  const problem = error ?? ask.error;
  const hintOr = (hint: React.ReactNode) => (problem ? <span role="alert" style={{ color: "var(--kit-crit)" }}>{problem}</span> : hint);

  const confirmOff = async () => {
    const confirmed = await confirmDialog({
      title: "Turn off texting?",
      message: `${textedName}'s number stops working. You can set it up again.`,
      confirmLabel: "Turn off",
      destructive: true,
    });
    if (confirmed) await turnOff();
  };

  return (
    <ModernSection group={CTO_SETTINGS_GROUP} anchor="bot.texting" title="iMessage">
      <ModernRows>
        {texts.state === "on" && textedId === bot.id ? (
          <ModernRow
            title={shownNumber(texts.number)}
            hint={hintOr(`Works from your number ending in ${texts.phoneLast4}`)}
            control={(
              <div className="flex items-center gap-2">
                {onIphone() ? <a className="kit-btn" data-size="sm" href={texts.link}>Open Messages</a> : null}
                <button type="button" className="kit-btn" data-size="sm" disabled={busy} onClick={() => void confirmOff()} data-testid="bot-texting-off">{busy ? "Turning off…" : "Turn off"}</button>
              </div>
            )}
          />
        ) : textedId && textedId !== bot.id ? (
          <ModernRow
            title={`You text ${textedName}`}
            hint={hintOr(ask.blocked ?? `One ${BRAND.BOT_NOUN} at a time. The number stays the same.`)}
            control={<button type="button" className="kit-btn" data-size="sm" disabled={busy || !ask.canAsk} onClick={() => void setUp(bot, null)} data-testid="bot-texting-switch">{busy ? "Switching…" : `Text ${bot.name} instead`}</button>}
          />
        ) : (
          <ModernRow
            title={`Text ${bot.name} from iMessage`}
            hint={hintOr(ask.blocked ?? (texts.state === "pending" ? "Waiting for your first text" : `${bot.name} sets it up with you in the chat`))}
            control={ask.canAsk ? (
              <button type="button" className="kit-btn" data-size="sm" disabled={ask.state !== "idle"} onClick={() => void ask.run()} data-testid="bot-texting-ask">
                {ask.state === "idle" ? (texts.state === "pending" ? "Finish in chat" : "Set it up") : "Asking…"}
              </button>
            ) : null}
          />
        )}
      </ModernRows>
    </ModernSection>
  );
}
