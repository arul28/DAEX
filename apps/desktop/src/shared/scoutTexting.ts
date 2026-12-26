import type { CloudScoutTexts, CloudScoutTextsProblem } from "../../../account-directory/src/cloud/contract";
import { BRAND } from "./brand";
import type { PendingInputRequest } from "./types/chat";

/**
 * The card a scout raises to set up texting (`daex scouts texting setup`,
 * docs/features/bots "Texting a scout"), and what each setup problem means.
 *
 * The card is the setup itself: the person types their number into it and
 * their app gives it to the account server, so the scout never sees or picks
 * the number that can text it. It closes by itself once the first text is in.
 * The metadata key makes it user-only (`isUserOnlyConsentCard`). A client that
 * doesn't know the card shows a plain question that says where to go.
 */
export const SCOUT_TEXTING_REQUEST_METADATA_KEY = "scoutTextingRequest" as const;
export const SCOUT_TEXTING_QUESTION_ID = "scout_texting" as const;
export const SCOUT_TEXTING_DONE_VALUE = "done" as const;

/** What the app sends as the person when they tap "Set it up". The iPhone app's twin: `ScoutTexts.ask`. */
export const SCOUT_TEXTING_ASK = "Set up texting so I can message you from iMessage.";

export type ScoutTextingRequestCard = { botId: string; name: string };

export function readScoutTextingRequestCard(
  request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined,
): ScoutTextingRequestCard | null {
  const raw = request?.providerMetadata?.[SCOUT_TEXTING_REQUEST_METADATA_KEY] as Partial<ScoutTextingRequestCard> | null | undefined;
  if (!raw || typeof raw !== "object" || typeof raw.botId !== "string" || typeof raw.name !== "string" || !raw.botId || !raw.name) return null;
  return { botId: raw.botId, name: raw.name };
}

/** One short line per problem, for the setup screens. The iPhone app's twin: `ScoutTexts.Problem.line`. */
export const SCOUT_TEXTING_PROBLEM_LINES: Record<CloudScoutTextsProblem["kind"], string> = {
  not_imessage: "That came in green. Turn on iMessage and resend.",
  wrong_code: "That had no code. Send the text we typed for you.",
  wrong_sender: "That wasn't your number. Switch it in Messages settings.",
  expired: "That took too long. Let's start again.",
  limit: "That's all the texts for today.",
};

/** What the scout is told, so it can walk the person through it. */
const SCOUT_TEXTING_PROBLEM_HELP: Record<CloudScoutTextsProblem["kind"], string> = {
  not_imessage: "Their last text came as a green SMS. Only blue iMessages are taken, since an SMS sender can be faked. On the iPhone: Settings > Apps > Messages, turn on iMessage, wait until it shows as on, then text again.",
  wrong_code: "Their first text didn't carry the code. They open that text again from the setup card (the button on an iPhone, the QR code elsewhere) and send it exactly as it is typed.",
  wrong_sender: "Their first text came from an email address or a different number than the one they entered. On the iPhone: Settings > Apps > Messages > Send & Receive, choose the phone number under \"Start New Conversations From\", then send the first text again.",
  expired: "Nobody sent the first text within 20 minutes, so that setup ended. Run setup again.",
  limit: "They used up today's 200 texts. It starts over at midnight UTC; the chat in the app keeps working.",
};

/** `daex scouts texting`: everything a scout needs to explain or fix texting. */
export type ScoutTextingReport = {
  texting: "on" | "waiting_for_first_text" | "off" | "another_scout" | "not_available" | "unknown";
  /** The number the person texts. */
  number?: string;
  /** Last four digits of the only phone it answers. */
  phoneEndsIn?: string;
  lastTextFromPersonAt?: string | null;
  lastTextToPersonAt?: string | null;
  /** This computer is picking texts up now. */
  pickingUpTexts?: boolean;
  /** An open question that texts wait behind. */
  waitingOnAnswer?: boolean;
  problem?: string;
  /** What to do or say next, in one line. */
  next: string;
};

const iso = (at: number | null | undefined): string | null => (at ? new Date(at).toISOString() : null);

export function scoutTextingReport(args: {
  botId: string;
  /** Null: signed out, or a server without texting. */
  texts: CloudScoutTexts | null;
  /** What only the scout's own computer knows. */
  here: { pickingUp: boolean; lastSentAt: number | null; sendFailed: string | null; waitingOnAnswer: boolean };
}): ScoutTextingReport {
  const { botId, texts, here } = args;
  const setup = `${BRAND.CLI} ${BRAND.BOTS_NOUN} texting setup`;
  if (!texts) return { texting: "unknown", next: `This computer couldn't reach the person's ${BRAND.NAME} account. Check it is signed in and online, then run this again.` };
  if (texts.state === "hidden") return { texting: "not_available", next: "Texting isn't open to new people right now. Say so plainly if they ask; there is nothing to set up or wait for." };
  const problem = texts.problem ? { problem: SCOUT_TEXTING_PROBLEM_HELP[texts.problem.kind] } : {};
  if (texts.state === "off") return { texting: "off", ...problem, next: `If they want it, run \`${setup}\`: it shows them a card, and you see when it is done.` };
  if (texts.botId !== botId) {
    return { texting: "another_scout", next: `They text another ${BRAND.BOT_NOUN}; one at a time. If they want you instead, run \`${setup}\`: the card asks them to switch, and the number stays the same.` };
  }
  const line = { number: texts.number, phoneEndsIn: texts.phoneLast4 };
  if (texts.state === "pending") {
    return { texting: "waiting_for_first_text", ...line, ...problem, next: `They still have to send the first text from the phone ending in ${texts.phoneLast4}. \`${setup}\` shows the card with the button again.` };
  }
  return {
    texting: "on",
    ...line,
    lastTextFromPersonAt: iso(texts.lastTextAt),
    lastTextToPersonAt: iso(here.lastSentAt),
    pickingUpTexts: here.pickingUp,
    ...(here.waitingOnAnswer ? { waitingOnAnswer: true } : {}),
    ...problem,
    next: !here.pickingUp
      ? "This computer isn't picking texts up; it is connecting again now. Run this again in a minute. If it stays this way, check it is signed in and online."
      : here.waitingOnAnswer
        ? "You have an open question, so new texts wait behind it. They answer it by text or in the app."
        : here.sendFailed
          ? `Your last text didn't go out (${here.sendFailed}). Try \`${BRAND.CLI} ${BRAND.BOTS_NOUN} text "…"\` again.`
          : problem.problem
            ? "Walk them through the fix above."
            : "It works. If a text got no answer, have them check the bubble is blue and that it went to the number above.",
  };
}
