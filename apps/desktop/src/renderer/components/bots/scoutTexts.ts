import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { CloudScoutTexts } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { SCOUT_TEXTING_ASK } from "../../../shared/scoutTexting";
import { newClientSendId } from "../../../shared/adeCloud/chatQueue";
import type { AgentChatSendArgs } from "../../../shared/types";
import type { BotSummary } from "../../../shared/types/bots";
import { runAccountCall, useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { botContactPhoto } from "./botContactPhoto";
import type { BotHomeView } from "./botHome";

/**
 * Texting a scout from the phone's Messages app: what the account server says,
 * changing it, and asking the scout to set it up. Drawn by `BotTexting.tsx`
 * (the note, Settings) and `chat/ScoutTextingCard.tsx` (the setup card).
 */

type Shown = Exclude<CloudScoutTexts, { state: "hidden" }>;
export type ScoutTextsView = { texts: Shown; onChange: (next: CloudScoutTexts) => void };

const PENDING_REREAD_MS = 3_000;

/**
 * What this account sees, `hidden` too; null until read. `untilTexted`: reads
 * again every 3 s while the first text is awaited, on a page that is on screen.
 */
export function useScoutTextsState(active: boolean, untilTexted = false): { texts: CloudScoutTexts | null; error: string | null; onChange: (next: CloudScoutTexts) => void } {
  const { state, retry } = useAdeCloudAccountRead(active ? { call: "scoutTexts" as const } : null);
  const pageShown = useProjectPageShown();
  const [changed, setChanged] = useState<CloudScoutTexts | null>(null);
  // A newer read replaces what the last change answered.
  useEffect(() => { if (state.status === "ready") setChanged(null); }, [state]);
  const texts = changed ?? state.data;
  // Reading again drops a read that began before the change, which would bring the old answer back.
  const onChange = useCallback((next: CloudScoutTexts) => { setChanged(next); retry(); }, [retry]);
  const waiting = active && untilTexted && pageShown && texts?.state === "pending";
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = window.setInterval(() => { if (!document.hidden) retry(); }, PENDING_REREAD_MS);
    return () => window.clearInterval(timer);
  }, [retry, waiting]);
  const error = texts ? null
    : state.status === "failed" ? state.message
      : state.status === "unsupported" ? `Update ${BRAND.NAME} to text a ${BRAND.BOT_NOUN}.` : null;
  return { texts, error, onChange };
}

/** The same, or null when there is nothing to show. */
export function useScoutTexts(active: boolean, untilTexted = false): ScoutTextsView | null {
  const { texts, onChange } = useScoutTextsState(active, untilTexted);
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

/** `run` asks this page's scout, in its chat, to set texting up; it rejects with a sentence when that couldn't be sent. `blocked`: why it can't be set up now, in a few words. */
export type ScoutTextingAsk = { run: (() => Promise<void>) | null; blocked: string | null };
export const ScoutTextingAskContext = createContext<ScoutTextingAsk>({ run: null, blocked: null });

/** What a page showing `bot` gives `ScoutTextingAskContext`. `openChat` runs once the message is in. */
export function useScoutTextingAsk(bot: BotSummary | null, home: BotHomeView, sessionId: string | null, send: (args: AgentChatSendArgs) => Promise<void>, openChat: () => void): ScoutTextingAsk {
  const texts = bot?.status?.texts === true;
  // Not before its first chat, and not on a computer whose DAEX is too old to text.
  const blocked = !bot ? null
    : home.offline ? `${home.label} is off`
      : !sessionId || (home.kind === "cloud" && !texts) ? `Say hi to ${bot.name} first`
        : home.kind === "machine" && !texts ? `Update ${BRAND.NAME} on ${home.label} first`
          : null;
  const canAsk = bot != null && blocked === null;
  return useMemo(() => ({
    // The person's own message: it starts a turn, or joins the one that is running.
    run: canAsk && sessionId ? async () => {
      await send({ sessionId, text: SCOUT_TEXTING_ASK, clientSendId: newClientSendId() });
      openChat();
    } : null,
    blocked,
  }), [blocked, canAsk, openChat, send, sessionId]);
}

/** One button that asks: idle, asking, asked. */
export function useAskForTexting(onAsked?: () => void) {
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

/* ── Numbers ── */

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
