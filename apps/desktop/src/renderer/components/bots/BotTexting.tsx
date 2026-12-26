import React, { useEffect, useState } from "react";
import { ChatCircle } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { SCOUT_TEXTING_PROBLEM_LINES } from "../../../shared/scoutTexting";
import type { BotSummary } from "../../../shared/types/bots";
import { useBot } from "../../state/botsStore";
import { CTO_SETTINGS_GROUP } from "../cto/ctoSettingsUi";
import { ModernRow, ModernRows, ModernSection } from "../settings/primitives";
import { confirmDialog } from "../ui/dialog/confirm";
import { BotAvatar } from "./avatar/BotAvatar";
import { onIphone, shownNumber, useAskForTexting, useScoutTexts, useScoutTextsChange, type ScoutTextsView } from "./scoutTexts";
import { BubbleTail, SceneClose, TextingSky } from "./textingScene";

/**
 * Texting a scout from the phone's Messages app (docs/features/bots, "Texting
 * a scout"): the note in its panel and its Settings section. Setup happens in
 * the scout's chat: both ask the scout, and it raises the card
 * (`chat/ScoutTextingCard.tsx`). `hidden` (no spot left, or not offered) draws
 * nothing at all.
 */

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
      <TextingSky small />
      <SceneClose label="Close" onClick={dismiss} testId="bot-texting-note-close" />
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
            hint={hintOr(texts.problem ? SCOUT_TEXTING_PROBLEM_LINES[texts.problem.kind] : `Works from your number ending in ${texts.phoneLast4}`)}
            control={(
              <div className="flex items-center gap-2">
                {onIphone() ? <a className="kit-btn" data-size="sm" href={texts.link}>Open Messages</a> : null}
                <button type="button" className="kit-btn" data-size="sm" disabled={busy} onClick={() => void confirmOff()} data-testid="bot-texting-off">{busy ? "Turning off…" : "Turn off"}</button>
              </div>
            )}
          />
        ) : textedId !== null && textedId !== bot.id ? (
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
