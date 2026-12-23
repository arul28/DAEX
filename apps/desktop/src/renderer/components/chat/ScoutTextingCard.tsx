import { useEffect, useState } from "react";
import { ArrowUp, ChatCircleText, X } from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import type { BotAvatarState } from "../../../shared/types/bots";
import { BRAND } from "../../../shared/brand";
import { SCOUT_TEXTING_PROBLEM_LINES, type ScoutTextingRequestCard } from "../../../shared/scoutTexting";
import { isImeComposing } from "../../lib/imeComposition";
import { useBot } from "../../state/botsStore";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import { botSkinHue, loadSkinnedUrl } from "../bots/avatar/botSkinArt";
import { botStillUrl } from "../bots/avatar/botSprites";
import { onIphone, typedNumber, useScoutTextsChange, useScoutTextsState } from "../bots/BotTexting";
import { BubbleTail, ScoutBubble, TextingBurst, TextingSky } from "../bots/textingScene";
import { AdeQrCode } from "../ui/AdeQrCode";
import { CardReceipt, cardEscapeHandler } from "./composerCardParts";
import "./scoutTextingCard.css";

/**
 * The texting setup card (`shared/scoutTexting.ts`): the whole setup, in the
 * scout's chat, drawn as the text thread it turns into. The scout asks, and the
 * person types their number into their own bubble, then sends the first text
 * from that iPhone. Both go from this window to the account, never through the
 * scout. The scout's computer closes the card once the first text is in.
 */
export function ScoutTextingComposer({ request, card, responding, error: hostError, onDecline }: {
  request: PendingInputRequest;
  card: ScoutTextingRequestCard;
  responding: boolean;
  error: string | null;
  onDecline: () => void;
}) {
  const bot = useBot(card.botId);
  const { texts, error: readError, onChange } = useScoutTextsState(true);
  const { busy, error: changeError, clearError, setUp } = useScoutTextsChange(onChange);
  const [phone, setPhone] = useState("");
  const [changingNumber, setChangingNumber] = useState(false);
  const face = useScoutFaceUrl(bot);
  const texted = texts?.state === "on" || texts?.state === "pending" ? texts : null;
  const elsewhere = texted !== null && texted.botId !== card.botId;
  const otherName = useBot(elsewhere ? texted.botId : null)?.name ?? `another ${BRAND.BOT_NOUN}`;
  const name = bot?.name ?? card.name;
  const error = changeError ?? readError ?? hostError;
  const waiting = texts?.state === "pending" && !elsewhere && !changingNumber ? texts : null;
  const on = texts?.state === "on" && !elsewhere;
  const asksNumber = texts !== null && texts.state !== "hidden" && !elsewhere && !on && !waiting;

  const submit = async () => {
    if (!bot || !phone.trim() || busy) return;
    await setUp(bot, phone.trim());
    setChangingNumber(false);
  };

  const words = error ?? (busy || !texts ? null
    : texts.state === "hidden" ? "Texting isn't open to new people right now."
      : elsewhere ? `You're texting ${otherName}. Want me instead?`
        : on ? "There you are! Text me any time."
          : waiting?.problem ? SCOUT_TEXTING_PROBLEM_LINES[waiting.problem.kind]
            : waiting ? (onIphone() ? "Now hit send in Messages." : "Scan this, then hit send.")
              : "What's your number? I'll only answer you.");
  const mood: BotAvatarState = on ? "done" : error || waiting?.problem ? "failed" : busy ? "thinking" : "idle";

  return (
    <div
      role="group"
      aria-label={request.title ?? `Text ${name} from iMessage`}
      data-testid="scout-texting-composer"
      data-state={texts?.state ?? "loading"}
      className="ade-icc ade-stc"
      onKeyDown={cardEscapeHandler({ responding, onDecline })}
      tabIndex={-1}
    >
      <TextingSky />
      {on ? <TextingBurst /> : null}
      <button type="button" className="ade-stc-close" disabled={responding} title="Not now (Esc)" aria-label="Not now" onClick={onDecline} data-testid="scout-texting-close">
        <X size={13} weight="bold" />
      </button>
      <span className="ade-stc-scout">
        {bot ? <BotAvatar look={bot.look} size={172} state={mood} playKey={mood} playbackGroup="scout-texting" /> : <ChatCircleText size={64} weight="duotone" aria-hidden />}
      </span>
      <div className="ade-stc-thread">
        {waiting ? (
          <span className="ade-stc-sent">
            <button type="button" onClick={() => { clearError(); setChangingNumber(true); }} data-testid="scout-texting-change">Change</button>
            <span className="ade-txt-bubble" data-from="me" aria-label={`Your number ends in ${waiting.phoneLast4}`}>
              {`••• ••• ${waiting.phoneLast4}`}
              <BubbleTail />
            </span>
          </span>
        ) : null}
        <ScoutBubble words={words} tone={error || waiting?.problem ? "problem" : undefined} />
        {asksNumber ? (
          <form
            className="ade-txt-bubble ade-stc-mine"
            data-from="me"
            onSubmit={(event) => { event.preventDefault(); void submit(); }}
          >
            <input
              aria-label="Your iPhone's number"
              placeholder="Your iPhone's number"
              inputMode="tel"
              autoComplete="tel"
              autoFocus
              value={phone}
              disabled={busy || responding}
              onChange={(event) => { setPhone((now) => typedNumber(now, event.target.value)); clearError(); }}
              onKeyDown={(event) => { if (event.key === "Enter" && isImeComposing(event)) event.preventDefault(); }}
              data-testid="scout-texting-phone"
            />
            <button type="submit" className="ade-stc-send" aria-label="Send" title="Send" disabled={busy || responding || !phone.trim() || !bot} data-testid="scout-texting-continue">
              <ArrowUp size={17} weight="bold" />
            </button>
            <BubbleTail />
          </form>
        ) : null}
        {elsewhere ? (
          <button type="button" className="ade-txt-bubble ade-stc-reply" data-from="me" disabled={busy} onClick={() => { if (bot) void setUp(bot, null); }} data-testid="scout-texting-switch">
            Switch to {name}
            <BubbleTail />
          </button>
        ) : null}
        {waiting && onIphone() ? (
          <a className="ade-txt-bubble ade-stc-reply" data-from="me" href={waiting.link}>
            Open Messages
            <BubbleTail />
          </a>
        ) : null}
      </div>
      {waiting && !onIphone() ? (
        <span className="ade-stc-code"><AdeQrCode value={waiting.link} title={`Text ${name}`} size={164} mark={face ?? undefined} /></span>
      ) : null}
    </div>
  );
}

/** The scout's face in its own colours, for the middle of the code. */
function useScoutFaceUrl(bot: ReturnType<typeof useBot>): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const animal = bot?.look.animal;
  const skin = bot?.look.skin;
  useEffect(() => {
    if (!animal) return undefined;
    let live = true;
    loadSkinnedUrl(botStillUrl(animal, 192), botSkinHue(skin), "still").then((next) => { if (live) setUrl(next); }, () => undefined);
    return () => { live = false; };
  }, [animal, skin]);
  return url;
}

/** The transcript record: waiting, on, or not set up. */
export function ScoutTextingReceipt({ card, resolution }: { card: ScoutTextingRequestCard; resolution: "accepted" | "declined" | "cancelled" | null }) {
  const bot = useBot(card.botId);
  const logo = <span className="ade-icc-receipt-logo" aria-hidden>{bot ? <BotAvatar look={bot.look} size={16} /> : <ChatCircleText size={15} />}</span>;
  const done = resolution === "accepted";
  return (
    <CardReceipt
      testId="scout-texting-receipt"
      logo={logo}
      state={resolution === null ? "open" : done ? "done" : "not-done"}
      before={done ? undefined : "Text "}
      name={bot?.name ?? card.name}
      after={done ? "is on iMessage" : resolution === null ? "from iMessage" : "from iMessage · not set up"}
    />
  );
}
