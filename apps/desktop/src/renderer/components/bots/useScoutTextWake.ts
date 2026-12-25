import { useEffect, useMemo, useState } from "react";
import type { CloudScoutTexts } from "../../../../../account-directory/src/cloud/contract";
import type { BotId } from "../../../shared/types/bots";
import type { AgentChatSessionSummary } from "../../../shared/types/chat";
import { runAccountCall } from "../../lib/adeCloudAccountRead";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import type { ScoutStart } from "../chat/cto/scoutStart";
import type { BotHomeView } from "./botHome";

/** A computer wakes in about 7 s, so a text has to be seen sooner than that. */
const TEXT_READ_MS = 3_000;
/** The same read while another scout is the one texted, or none is. */
const IDLE_READ_MS = 60_000;
/** A page opened this soon after a text still says so. */
const FRESH_TEXT_MS = 60_000;
/** A wake that takes longer was refused or failed: the line ends without a word. */
const WAKE_MAX_MS = 90_000;
/** From its open chat to the scout's turn, which says the rest itself. */
const OPEN_GRACE_MS = 5_000;

type TextWake = { botId: BotId; sinceMs: number };

/** When the text that is new in `next` came, or null. */
function newTextAt(before: CloudScoutTexts | null, next: CloudScoutTexts, botId: BotId, now: number): number | null {
  if (next.state !== "on" || next.botId !== botId || !next.lastTextAt) return null;
  if (!before) return now - next.lastTextAt < FRESH_TEXT_MS ? next.lastTextAt : null;
  // Texting that was just turned on, or moved here, brought no text to this scout.
  if (before.state !== "on" || before.botId !== botId) return null;
  return next.lastTextAt > (before.lastTextAt ?? 0) ? next.lastTextAt : null;
}

/**
 * A text from the person's phone is waking this scout's DAEX Cloud computer.
 * The account server wakes it and no window is told, so the open page of a
 * resting scout reads when it was last texted. Answers the chat's line meanwhile,
 * or null when no text is on its way in.
 */
export function useScoutTextWake({ botId, home, chatShown, chat, chatFailed, signedOut, turnActive }: {
  botId: BotId;
  home: BotHomeView;
  /** Its chat is on screen, not its settings or a folded window. */
  chatShown: boolean;
  /** Its chat as its live home opened it, or null until then. */
  chat: AgentChatSessionSummary | null;
  chatFailed: boolean;
  /** Its computer lost its sign-in: no text wakes it. */
  signedOut: boolean;
  /** A turn runs in the scout's live chat: its own line takes over. */
  turnActive: boolean;
}): ScoutStart | null {
  const pageShown = useProjectPageShown();
  const visible = useDocumentVisible();
  const reads = pageShown && visible && chatShown && home.resting && home.machineKey !== null && !signedOut;
  const [wake, setWake] = useState<TextWake | null>(null);
  useEffect(() => {
    if (!reads) return undefined;
    let stopped = false;
    let timer: number | null = null;
    let before: CloudScoutTexts | null = null;
    const read = async () => {
      const answer = await runAccountCall({ call: "scoutTexts" });
      if (stopped) return;
      const texts = answer?.ok ? answer.result : null;
      if (texts) {
        const now = Date.now();
        const textedAt = newTextAt(before, texts, botId, now);
        // This computer's clock can be off from the server's.
        if (textedAt !== null) setWake({ botId, sinceMs: Math.min(now, Math.max(textedAt, now - FRESH_TEXT_MS)) });
        before = texts;
      }
      const mine = before !== null && "botId" in before && before.botId === botId;
      timer = window.setTimeout(() => void read(), mine ? TEXT_READ_MS : IDLE_READ_MS);
    };
    void read();
    return () => {
      stopped = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [botId, reads]);

  // It can have answered before its chat opened here.
  const answered = wake !== null && chat !== null && chat.status !== "active" && Date.parse(chat.lastActivityAt) > wake.sinceMs;
  const over = turnActive || answered || signedOut;
  const opened = chat !== null || chatFailed;
  useEffect(() => {
    if (!wake) return undefined;
    const timer = window.setTimeout(() => setWake(null), over ? 0 : opened ? OPEN_GRACE_MS : WAKE_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [opened, over, wake]);

  const sinceMs = wake?.botId === botId && !over ? wake.sinceMs : null;
  return useMemo(() => (sinceMs === null ? null : {
    waiting: { label: home.live ? "Reading your text…" : "Got your text, waking up…", sinceMs },
    failure: null,
  }), [home.live, sinceMs]);
}
