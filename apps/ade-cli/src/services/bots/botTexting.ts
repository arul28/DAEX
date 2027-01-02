/**
 * DAEX Scouts: texting a scout from Messages, on the scout's home computer.
 *
 * The account server (`scoutTexts.ts` there) owns the number, checks who
 * sent each text and puts it on a webhook relay hook. This picks texts up
 * from that hook while the texted scout lives here, sends each into the
 * scout's own chat as the person's message, and texts the answer back.
 *
 * - One scout per account (the `bots.texting` row). Its home connects; every
 *   other computer does nothing.
 * - A text's answer is the last message of the turn that read it. A quick
 *   reply mid-turn is texted at once. A child or another scout reporting back
 *   later is texted too while the conversation is by text.
 * - A question goes out with choices to tap, one question at a time. A card
 *   only the person may answer (a secret, a sign-in, spending) is never
 *   asked or answered by text: the text links to the scout in DAEX.
 * - What it still owes, and an answer that hasn't gone out yet, is on disk
 *   (`texting.json`), so a restart or a bad connection still answers.
 * - A text that joins a running turn can wait in Claude's own queue, which a
 *   failed turn or a restart may take along without a word. Claude starts on
 *   what waits as soon as a turn is over, so a text still waiting once the
 *   scout has gone quiet is lost: the person is asked to send it again.
 * - Raw errors are never texted.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { CLOUD_SCOUT_TEXT_CHOICES, CLOUD_SCOUT_TEXT_FILE_MAX_BYTES, CLOUD_SCOUT_TEXTS_PER_DAY, type CloudScoutTextEvent, type CloudScoutTextSend } from "../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { stageAttachmentBytes } from "../../../../desktop/src/shared/chatAttachmentStagingFs";
import { assistantRefreshOffer, isDroppedSteerDeliveryState, isParentVisibleTranscriptEnvelope, steerReachedModel } from "../../../../desktop/src/shared/chatTranscript";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { parseCodexShellSlashCommand, parseCodexUserShellDraft } from "../../../../desktop/src/shared/codexComposerCommands";
import { buildDeeplink } from "../../../../desktop/src/shared/deeplinks";
import { isRedirectablePendingRequest, optionsForQuestion } from "../../../../desktop/src/shared/pendingInputAnswers";
import { approvalPlainWords, pendingInputIsAnswerable, pendingInputItemId, resolvePendingInputResponse, type PendingInputResponseFlags } from "../../../../desktop/src/shared/pendingInputCommand";
import { CTO_INTERIM_REPLY_ID_PREFIX, type AgentChatEventEnvelope, type AgentChatEventMetadata, type AgentChatFileRef, type AgentChatTextPhase, type PendingInputRequest } from "../../../../desktop/src/shared/types/chat";
import type { BotId } from "../../../../desktop/src/shared/types/bots";
import { isUserOnlyConsentCard } from "../../../../desktop/src/shared/types/macDesktop";
import { createWebhookRelayDrain } from "../../../../desktop/src/main/services/automations/webhookRelayDrain";
import type { AgentChatService } from "../../../../desktop/src/main/services/chat/agentChatService";
import { isPersonAuthoredUserMessage } from "../../../../desktop/src/main/services/chat/crossMachineHandoffSource";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { cardTimeoutMs, cardWasDeclined, joinInFlight } from "../../../../desktop/src/main/services/chat/chatCardRequest";
import {
  readScoutTextingRequestCard,
  SCOUT_TEXTING_DONE_VALUE,
  SCOUT_TEXTING_QUESTION_ID,
  SCOUT_TEXTING_REQUEST_METADATA_KEY,
  scoutTextingReport,
  type ScoutTextingReport,
} from "../../../../desktop/src/shared/scoutTexting";
import { attachmentMimeTypeForPath } from "../fileAttachment";
import { textBubbles } from "./botTextFormat";

type TextEvent = Extract<CloudScoutTextEvent, { type: "text" }>;
type Chat = Pick<AgentChatService, "sendMessage" | "listPendingInputs" | "isPendingInputLeftByRestart" | "respondToInput" | "requestChatInput" | "respondToDaexCard" | "isCtoThreadBusy">;
/** The texted scout's chat, on this computer. */
export type BotTextingHost = { chat: Chat; sessionId: string; attachmentsDir: string };

/** What `daex scouts texting setup` tells the scout. */
export type ScoutTextingSetupResult = { status: "on" | "declined" | "timed_out" | "not_available" | "unknown"; next: string };

export type BotTextingDeps = {
  /** The account's `bots.texting` row (`BotRegistryParse.texting`). */
  texting: () => { botId: BotId; at: string } | null;
  /** Reads the account's scouts again now. False when it couldn't. */
  pull: () => Promise<boolean>;
  isHere: (botId: BotId) => boolean;
  isDeleted: (botId: BotId) => boolean;
  /** Starts the scout's chat service when it isn't up, and its chat when it has none. */
  host: (botId: BotId) => Promise<BotTextingHost>;
  api: () => Promise<CloudApiClient | null>;
  readAccountToken: () => Promise<string | null>;
  relayBaseUrl: () => string;
  fetchImpl: typeof fetch;
  stateDir: string;
  /** True while DAEX Cloud moves this computer to a new one: a text then waits on the relay. */
  movingOut?: () => boolean;
  /** True while a move has brought the scout's files here and its home isn't written yet: what is kept is its own. */
  arriving?: () => boolean;
  /** Which run of DAEX this is; a test names its own. */
  runId?: string;
  logger: Logger;
  now: () => number;
};

/** A text to the person that hasn't gone out yet. Its key makes a second try land once. */
type Outgoing = { key: string; text: string; at: number };

/** How a send ended. `refused`: another try would fail the same way. */
type Sent = { messageId: string | null } | "refused" | "failed";
const went = (sent: Sent): sent is { messageId: string | null } => typeof sent === "object";

/** The question now out as a text. */
type Asked = {
  itemId: string;
  /** The question of the request being asked, from 0. */
  index: number;
  /** `--answer`-style answers to its earlier questions. */
  answers: string[];
  /** The poll's id, when it has choices to tap. */
  messageId: string | null;
  /** Only the person may answer it, in DAEX. */
  inApp: boolean;
  /** Its choices are on their way out. Still set after a restart: the restart cut that off. */
  sending?: true;
};

type Written = { key: string; itemId: string; phase?: AgentChatTextPhase; text: string; worked: boolean; owed: boolean };
const NOTHING_WRITTEN: Written = { key: "", itemId: "", text: "", worked: true, owed: false };

/** Names this run of DAEX in what it saves (`Handed.waiting`): Claude's queue ends with the process, not with this service. */
const PROCESS_RUN = randomUUID();

/** A text handed to the scout. It is owed an answer only while `read`: until its turn is over, or an early answer. */
type Handed = {
  /** Its message in the chat. */
  id: string;
  textId: string;
  /** The running turn has it. */
  read?: true;
  /** It waits in Claude's own queue (`command_lifecycle`; the other providers have none), in this run of DAEX. */
  waiting?: string;
  /** A turn ended while it waited: a Stop now is not about this text. */
  older?: true;
};

type State = {
  v: 1;
  botId: BotId | null;
  /** The setup this is of: when it was made (`CloudScoutTextsConnected`, and the row's `at`). */
  at: string | null;
  sessionId: string | null;
  /** Where the person last wrote to this scout, and when they last texted. */
  lastFrom: "text" | "app";
  lastTextAt: number;
  /** Texts the scout has not read yet (`phoneText.id`), oldest first. */
  unread: string[];
  handed: Handed[];
  /** What the person typed in DAEX while a turn ran (`steerId`): Claude may answer it in a turn of its own. */
  typedInApp: string[];
  /** The run of DAEX in which a turn started that isn't over yet. */
  turnIn: string | null;
  /** The running turn asked something and was answered by text: its last message is owed, whatever becomes of the texts. */
  due: boolean;
  /** The failed turn (its text's key) that left something unanswered. Told once the scout has gone quiet, unless a later turn answers or the person goes on in DAEX. */
  snag: string | null;
  asked: Asked | null;
  /** Texts that came while a question the person must answer first was open. */
  held: TextEvent[];
  /** The card a restart left open that the newest text closes: `held` doesn't wait for it. */
  closes: string | null;
  /** How often in a row the scout's chat didn't open for `held`. On disk: a cloud Mac starts anew for each try. */
  hostTries: number;
  outgoing: Outgoing[];
  /** Relay deliveries already handled, newest last. */
  seen: string[];
};

const STATE_FILE = "texting.json";
const SEEN_MAX = 200;
const STARTED_WORK_MAX = 1_000;
const HANDED_MAX = 50;
/** An answer still unsent after this is old news. The server keeps a key for a day. */
const OUTGOING_KEEP_MS = 6 * 60 * 60_000;
const OUTGOING_RETRY_MS = 5 * 60_000;
/** A conversation counts as "by text" this long after the person's last text. */
const BY_TEXT_MS = 24 * 60 * 60_000;
/** Messages drops the typing dots after about a minute. */
const TYPING_REFRESH_MS = 45_000;
const TYPING_MAX_MS = 15 * 60_000;
/** The scout is quiet this long after a turn. A failed one often goes on by itself (another model, a retry), and Claude starts on a waiting text at once. */
const QUIET_MS = 25_000;
/** An `approval_request` is often answered by DAEX at once. */
const ASK_DELAY_MS = 400;
/** After a failure the last wait repeats. After "not this scout" it stops there: the row and the server can disagree for a moment, not for long. */
const CONNECT_RETRY_MS = [3_000, 30_000, 60_000, 5 * 60_000, 15 * 60_000] as const;
const SEND_RETRY_MS = [2_000, 8_000, 30_000] as const;
const HANDLE_TRIES = 3;
const HANDLE_RETRY_MS = 15_000;
/** The waits for a scout's chat that doesn't open, while texts wait for it. After the last one the person hears that they didn't go. */
const HOST_RETRY_MS = [HANDLE_RETRY_MS, 60_000, 5 * 60_000, 15 * 60_000] as const;
/** A scout that moved to another computer is gone after this. As this one starts, its home can look like another for a moment. */
const LEFT_MS = 60_000;
/** While a text was on its way to its scout. The new setup's state never takes it: the relay gives it again, and `receive` drops it. */
const MOVED = "texting moved, or was set up again";
const QUESTION_CHARS = 1_200;
/** How often an open setup card asks the account server whether the first text is in. */
const SETUP_POLL_MS = 3_000;

const YES = /^(y|yes|yep|yeah|yup|sure|ok|okay|approve|approved|accept|allow|go|go ahead|do it|👍)[.!]*$/i;
const NO = /^(n|no|nope|nah|deny|denied|decline|reject|stop|don'?t|do not|👎)[.!]*$/i;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

const freshState = (botId: BotId | null): State =>
  ({ v: 1, botId, at: null, sessionId: null, lastFrom: "app", lastTextAt: 0, unread: [], handed: [], typedInApp: [], turnIn: null, due: false, snag: null, asked: null, held: [], closes: null, hostTries: 0, outgoing: [], seen: [] });

/** A texted file's extension, for its name on disk. */
const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", "image/heif": "heif",
  "application/pdf": "pdf", "text/plain": "txt", "text/csv": "csv", "video/mp4": "mp4", "video/quicktime": "mov",
  "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/x-caf": "caf",
};

function eventOf(raw: Buffer): CloudScoutTextEvent | null {
  try {
    const event = JSON.parse(raw.toString("utf8")) as Partial<CloudScoutTextEvent> | null;
    if (event?.v !== 1 || typeof event.id !== "string" || !event.id || typeof event.botId !== "string") return null;
    if (event.type === "text") return typeof event.text === "string" && Array.isArray(event.files) ? event as CloudScoutTextEvent : null;
    return event.type === "choice" && typeof event.choice === "string" && typeof event.messageId === "string" ? event as CloudScoutTextEvent : null;
  } catch {
    return null;
  }
}

/** What one step of a request asks: its words, and the choices when they fit a poll. */
function stepOf(request: PendingInputRequest, index: number): { text: string; options: string[] } {
  const question = request.questions?.[index];
  const words = (...parts: Array<string | null | undefined>) =>
    clip([...new Set(parts.map((part) => part?.trim()).filter(Boolean))].join("\n\n"), QUESTION_CHARS);
  if (!pendingInputIsAnswerable(request)) {
    const card = question ? optionsForQuestion(request, question, 0).map((option) => option.label.trim()) : [];
    return { text: words(request.title, approvalPlainWords(request)) || "Can I go ahead?", options: card.length >= 2 && fitsPoll(card) ? card : ["Approve", "No"] };
  }
  const offered = question ? optionsForQuestion(request, question, index) : request.options ?? [];
  const labels = offered.map((option) => option.label.trim());
  const text = question ? words(question.question || question.header) : words(request.title, request.description);
  const details = offered.filter((option) => option.description?.trim()).map((option) => `${option.label.trim()}: ${option.description!.trim()}`);
  if (!labels.length) return { text, options: [] };
  if (!question?.multiSelect && fitsPoll(labels)) return { text: words(text, details.join("\n")), options: labels };
  const list = offered.map((option, at) => `${at + 1}. ${option.label.trim()}${option.description?.trim() ? `: ${option.description.trim()}` : ""}`).join("\n");
  return { text: `${words(text, list)}\n\n${question?.multiSelect ? "Reply with the numbers you want, like 1, 3." : "Reply with a number."}`, options: [] };
}

function fitsPoll(labels: string[]): boolean {
  return labels.length >= CLOUD_SCOUT_TEXT_CHOICES.min && labels.length <= CLOUD_SCOUT_TEXT_CHOICES.max && labels.every((label) => label && label.length <= CLOUD_SCOUT_TEXT_CHOICES.labelChars)
    && new Set(labels).size === labels.length;
}

const isTerminalWait = ({ providerMetadata: meta }: PendingInputRequest): boolean =>
  Boolean(meta?.cliWaitSessionId || meta?.claude_cloud_sign_in || meta?.cloudLaunchSignIn);

/** A request that must never go through a text: only the person may answer it, or an answer is a secret. */
const mustBeInApp = (request: PendingInputRequest): boolean =>
  isTerminalWait(request) || isUserOnlyConsentCard(request.providerMetadata) || (request.questions ?? []).some((question) => question.isSecret);

export function createBotTexting(deps: BotTextingDeps) {
  const { logger, now } = deps;
  const file = path.join(deps.stateDir, STATE_FILE);
  let disposed = false;
  /** The texting row this computer acts on (`botId|at`), or "" for none. */
  let currentKey = "";
  let hookId: string | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** The newest try at the line, and whether it still runs. An older one's late answer counts for nothing. */
  let lineTry = 0;
  let connecting = false;
  let retryDrainTimer: ReturnType<typeof setTimeout> | null = null;
  let retryHeldTimer: ReturnType<typeof setTimeout> | null = null;
  let nextHeldRetryAt: number | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  let askTimer: ReturnType<typeof setTimeout> | null = null;
  let outgoingTimer: ReturnType<typeof setTimeout> | null = null;
  let nextOutgoingRetryAt: number | null = null;
  let leftTimer: ReturnType<typeof setTimeout> | null = null;
  /** The deleted scout whose number this computer is giving back. */
  let givingBack: BotId | null = null;
  let typing: { timer: ReturnType<typeof setInterval>; until: number } | null = null;
  let outbox: Promise<unknown> = Promise.resolve();
  const tries = new Map<string, number>();
  /** The assistant message being written now (`worked`: the scout went on to do something), and whether the running turn is a report coming back (a child, a scout). */
  let message: Written = NOTHING_WRITTEN;
  let reaction: string | null = null;
  let turnReports = false;
  /** Commands, edits and searches already seen to start: they report again while they run. */
  const startedWork = new Set<string>();
  const runId = deps.runId ?? PROCESS_RUN;
  let releasing: Promise<void> | null = null;
  /** What this computer last managed to text, and why the last try didn't go, for the scout's own check. */
  let lastSend: { at: number | null; failed: string | null } = { at: null, failed: null };
  /** The question whose choices this run is sending. */
  let sendingAsk: Asked | null = null;
  const setups = new Map<string, Promise<ScoutTextingSetupResult>>();
  /** This setup's kept texts on their way out, by key. */
  let leaving = new Map<string, Promise<Sent>>();

  const load = (): State => {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<State> & { owed?: boolean; more?: number };
      if (saved?.v !== 1) return freshState(null);
      // Written by 1.2.154-beta.3 or older in the middle of a turn: it counted the texts in Claude's queue as owed too.
      const waiting = saved.handed?.filter((handed) => handed.waiting && !("left" in handed)).length ?? 0;
      return { ...freshState(null), due: saved.owed === true && 1 + (saved.more ?? 0) > waiting, ...saved };
    } catch (error) {
      // No file yet means nothing is owed. A broken one may have held an answer; its message can quote a text, so only the kind is logged.
      const kind = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : "unknown");
      if (kind !== "ENOENT") logger.warn("bots.texting_state_unreadable", { error: kind });
    }
    return freshState(null);
  };
  let state = load();
  const save = (): void => {
    try {
      fs.mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
      writeFileAtomic(file, JSON.stringify(state), { mode: 0o600 });
    } catch (error) {
      logger.warn("bots.texting_state_not_saved", { error: errorText(error) });
    }
  };

  const linkOf = (botId: BotId): string => buildDeeplink({ kind: "bot", botId }, { form: "https" });
  const readTexts = (): Handed[] => state.handed.filter(({ read }) => read);
  /** What the running turn writes last is an answer to the person's phone. */
  const owed = (): boolean => state.due || state.snag !== null || readTexts().length > 0;
  /** The scout's chat has, or may have, something for the person's phone. */
  const owesAnswer = (): boolean => owed() || state.asked !== null || state.unread.length > 0;
  const byText = (): boolean => state.lastFrom === "text" && now() - state.lastTextAt < BY_TEXT_MS;

  /** Texting is on here, and still the setup that `own` is of. */
  const isLive = (own: State): boolean => state === own && currentKey !== "";

  /* ── Out ── */

  /** One send, in order after the ones before it. Dropped once texting is off, has moved or was set up again: it was for the last phone. */
  const send = (body: CloudScoutTextSend): Promise<Sent> => {
    const own = state;
    const told = lastSend;
    const run = async (): Promise<Sent> => {
      for (let attempt = 0; isLive(own); attempt += 1) {
        try {
          const api = await deps.api();
          if (!isLive(own)) break;
          if (!api) throw new Error("signed out");
          const answer = await api.sendScoutText({ ...body, ...(own.at ? { at: own.at } : {}) });
          if (body.kind !== "typing") Object.assign(told, { at: now(), failed: null });
          return answer;
        } catch (error) {
          const refused = error instanceof CloudApiError && error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 408;
          if (refused || body.kind === "typing" || attempt >= SEND_RETRY_MS.length) {
            const code = error instanceof CloudApiError ? error.code : "error";
            if (body.kind !== "typing") told.failed = code;
            logger.warn("bots.text_not_sent", { botId: body.botId, kind: body.kind, code });
            // Turned off, moved to another scout, or set up again: `connect` hears which.
            if (error instanceof CloudApiError && error.code === "not_texting" && isLive(own)) reconnect(CONNECT_RETRY_MS[0]);
            return refused ? "refused" : "failed";
          }
          await wait(SEND_RETRY_MS[attempt]!);
        }
      }
      return "failed";
    };
    const sent = outbox.then(run, run);
    outbox = sent;
    return sent;
  };

  const sendKept = async (botId: BotId, { key, text }: Outgoing): Promise<Sent> => {
    // Signed out, turned off or on another computer: it waits for the line (`connect`), and a new setup drops it.
    if (!currentKey) return "failed";
    const own = state;
    const sent = await joinInFlight(leaving, key, () => send({ botId, kind: "text", text, key }));
    if (disposed || state !== own) return sent;
    if (sent === "failed") {
      if (!outgoingTimer) {
        nextOutgoingRetryAt = now() + OUTGOING_RETRY_MS;
        outgoingTimer = setTimeout(() => {
          outgoingTimer = null;
          nextOutgoingRetryAt = null;
          flushOutgoing(botId);
        }, OUTGOING_RETRY_MS);
        outgoingTimer.unref?.();
      }
      return sent;
    }
    state.outgoing = state.outgoing.filter((entry) => entry.key !== key);
    if (!state.outgoing.length) {
      if (outgoingTimer) {
        clearTimeout(outgoingTimer);
        outgoingTimer = null;
      }
      nextOutgoingRetryAt = null;
    }
    save();
    return sent;
  };
  /** Texts the person. Kept on disk until it went, so a restart or a bad connection doesn't lose it. */
  const say = async (botId: BotId, text: string, key: string): Promise<Sent> => {
    // Texting moved to another scout meanwhile: what is kept goes out as that one's, and the server takes no more of this one's.
    if (state.botId !== botId) return "refused";
    const entry = { key, text, at: now() };
    state.outgoing = [...state.outgoing.filter((kept) => kept.key !== key), entry];
    save();
    return sendKept(botId, entry);
  };
  /** Tries again what never went out, oldest first. */
  function flushOutgoing(botId: BotId): void {
    if (!currentKey || state.botId !== botId) return;
    state.outgoing = state.outgoing.filter((entry) => now() - entry.at < OUTGOING_KEEP_MS);
    if (!state.outgoing.length) nextOutgoingRetryAt = null;
    save();
    for (const entry of state.outgoing) void sendKept(botId, entry);
  }

  const reply = (botId: BotId, markdown: string, key: string): void => {
    // Text messages have no action renderer. Leave explicit sendFromScout text alone.
    const visible = assistantRefreshOffer(markdown).text;
    textBubbles(visible, linkOf(botId)).forEach((text, index) => void say(botId, text, `${key}:${index}`));
  };

  const stopTyping = (): void => {
    if (!typing) return;
    clearInterval(typing.timer);
    typing = null;
  };
  /** Typing dots, kept up while the scout works. The first one also tells the server this computer has the text. */
  const startTyping = (botId: BotId): void => {
    if (!currentKey) return;
    void send({ botId, kind: "typing" });
    if (typing) {
      typing.until = now() + TYPING_MAX_MS;
      return;
    }
    const timer = setInterval(() => {
      if (disposed || !typing || now() > typing.until || state.asked) return stopTyping();
      void send({ botId, kind: "typing" });
    }, TYPING_REFRESH_MS);
    timer.unref?.();
    typing = { timer, until: now() + TYPING_MAX_MS };
  };

  /* ── Questions ── */

  const leftByRestart = (host: BotTextingHost, request: PendingInputRequest): boolean =>
    host.chat.isPendingInputLeftByRestart({ sessionId: host.sessionId, itemId: pendingInputItemId(request) });

  /**
   * The question the scout's chat waits on. Not a card a restart left open
   * that a text can't answer (its subagent stopped, or it needs the app): the
   * chat takes the text itself, and waiting for that card could hold it for good.
   */
  const openRequest = (host: BotTextingHost, notify = false): PendingInputRequest | null => {
    let childWait: PendingInputRequest | null = null;
    for (const request of host.chat.listPendingInputs({ sessionId: host.sessionId }).requests) {
      if ((mustBeInApp(request) || request.kind === "plan_approval" || request.subagent) && leftByRestart(host, request)) continue;
      // The child waits in the app. Its link must never take an answer,
      // hold a text, or hide a question the Scout itself is asking.
      if (request.subagent && isTerminalWait(request)) childWait ??= request;
      else return request;
    }
    return notify ? childWait : null;
  };

  const ask = async (botId: BotId, request: PendingInputRequest, index: number, answers: string[]): Promise<void> => {
    const itemId = pendingInputItemId(request);
    const inApp = mustBeInApp(request);
    stopTyping();
    // Saved before it is sent: an answer can beat the send's own reply.
    const asking: Asked = inApp ? { itemId, index: 0, answers: [], messageId: null, inApp } : { itemId, index, answers, messageId: null, inApp };
    const step = inApp ? null : stepOf(request, index);
    if (step?.options.length) {
      asking.sending = true;
      sendingAsk = asking;
    }
    state.asked = asking;
    save();
    /** Kept and tried again when it fails; one the server refuses is asked anew at the next text. */
    const askInWords = async (text: string, key: string): Promise<void> => {
      if (await say(botId, text, key) !== "refused" || state.asked !== asking) return;
      state.asked = null;
      save();
    };
    if (!step) return await askInWords(`I need you in ${BRAND.NAME} for this one: ${linkOf(botId)}`, `ask:${itemId}:app`);
    const key = `ask:${itemId}:${index}`;
    if (!step.options.length) return await askInWords(step.text, key);
    const sent = await send({ botId, kind: "choices", text: step.text, options: step.options, key });
    if (disposed || state.asked !== asking) return;
    delete asking.sending;
    // No choices to tap then: the same question in words, which an answer in words fits as well.
    if (!went(sent)) return await askInWords([step.text, ...step.options.map((option, at) => `${at + 1}. ${option}`)].join("\n"), `${key}:words`);
    asking.messageId = sent.messageId;
    save();
  };

  /** Texts the scout's open question, once, while the conversation is by text. */
  const askIfOpen = async (botId: BotId): Promise<void> => {
    const own = state;
    if (!isLive(own) || !byText()) return;
    const host = await deps.host(botId);
    // A chat can take a while to open: texting may be off by now, or for another scout or phone.
    if (!isLive(own) || !byText()) return;
    const request = openRequest(host, true);
    // The newest text closes this one: nobody has to answer it.
    if (!request || pendingInputItemId(request) === state.closes) return;
    const asked = state.asked;
    if (pendingInputItemId(request) !== asked?.itemId || (!asked.inApp && mustBeInApp(request))) await ask(botId, request, 0, []);
    // Cut off by a restart: the same step again, under the same key, so it can't arrive twice.
    else if (asked.sending && asked !== sendingAsk) await ask(botId, request, asked.index, asked.answers);
  };
  const askSoon = (botId: BotId): void => {
    if (askTimer) return;
    askTimer = setTimeout(() => {
      askTimer = null;
      askIfOpen(botId).catch((error: unknown) => logger.warn("bots.text_question_failed", { botId, error: errorText(error) }));
    }, ASK_DELAY_MS);
    askTimer.unref?.();
  };

  const answerWith = async (host: BotTextingHost, request: PendingInputRequest, flags: Partial<PendingInputResponseFlags>): Promise<void> => {
    const { itemId, decision, answers, responseText } = resolvePendingInputResponse([request], true, { sessionId: host.sessionId, itemId: pendingInputItemId(request), ...flags });
    const own = state;
    const before = { asked: own.asked, due: own.due };
    state.asked = null;
    // What the scout does with the answer is texted, whoever started the turn.
    state.due = true;
    save();
    try {
      await host.chat.respondToInput({ sessionId: host.sessionId, itemId, decision, ...(answers ? { answers } : {}), ...(responseText ? { responseText } : {}) });
    } catch (error) {
      // Still open: the retry must find the same question.
      Object.assign(own, before);
      save();
      throw error;
    }
  };

  /**
   * The person's words or tap for the open question. True: they answered it
   * (or were told how to). False: it is a message of its own.
   */
  const takeAnswer = async (botId: BotId, host: BotTextingHost, request: PendingInputRequest, words: string, eventId: string): Promise<boolean> => {
    const itemId = pendingInputItemId(request);
    const asked = state.asked?.itemId === itemId ? state.asked : null;
    if (!asked) return false;
    if (asked.inApp || mustBeInApp(request)) {
      await say(botId, `I'm still waiting on you in ${BRAND.NAME}: ${linkOf(botId)}`, `wait:${eventId}`);
      return false;
    }
    if (!pendingInputIsAnswerable(request)) {
      const label = stepOf(request, 0).options.find((option) => option.toLowerCase() === words.toLowerCase());
      const card = request.questions?.[0] ? optionsForQuestion(request, request.questions[0], 0) : [];
      const picked = label ? card.find((option) => option.label.trim() === label) : undefined;
      if (picked) await answerWith(host, request, { options: [picked.value] });
      else if (YES.test(words)) await answerWith(host, request, { decision: "accept" });
      else if (NO.test(words)) await answerWith(host, request, { decision: "decline" });
      else return false;
      return true;
    }
    const question = request.questions?.[asked.index];
    const offered = question ? optionsForQuestion(request, question, asked.index) : request.options ?? [];
    const matches = (value: string): boolean => /^\d+$/.test(value)
      ? Boolean(offered[Number(value) - 1])
      : offered.some((option) => [option.label, option.value].some((name) => name.trim().toLowerCase() === value.toLowerCase()));
    const parts = question?.multiSelect && !matches(words) ? words.split(/\s*(?:,|\band\b|\n)\s*/i).filter(Boolean) : [words];
    if (offered.length && !parts.every(matches) && (question?.allowsFreeform ?? request.allowsFreeform) === false) {
      await say(botId, `I need one of these: ${offered.map((option) => option.label.trim()).join(", ")}`, `again:${eventId}`);
      return true;
    }
    const answers = question
      ? [...asked.answers, ...(parts.every(matches) ? parts : [words]).map((value) => `${asked.index + 1}=${value}`)]
      : parts;
    if (request.questions && asked.index + 1 < request.questions.length) await ask(botId, request, asked.index + 1, answers);
    else await answerWith(host, request, question ? { answers } : { options: answers });
    return true;
  };

  /* ── In ── */

  const download = async (host: BotTextingHost, files: TextEvent["files"]): Promise<AgentChatFileRef[]> => {
    const refs: AgentChatFileRef[] = [];
    for (const { id } of files) {
      const api = await deps.api();
      if (!api) throw new Error("signed out");
      const found = await api.scoutTextFile(id);
      if (!found) continue;
      const contentType = found.contentType.split(";")[0]!.trim().toLowerCase();
      const { path: saved } = await stageAttachmentBytes({
        content: Buffer.from(found.bytes),
        filename: `text-${id.slice(-8)}.${EXTENSIONS[contentType] ?? "bin"}`,
        attachmentsDir: host.attachmentsDir,
      });
      refs.push({ path: saved, type: contentType.startsWith("image/") ? "image" : "file", mimeType: contentType });
    }
    return refs;
  };

  /** Texting was set up again since, maybe with another phone: nothing sent before may join what that one asks. */
  const stopIfSetUpAgain = (own: State): void => {
    if (state !== own && state.botId === own.botId) throw new Error(MOVED);
  };
  /** `own`: the state of the scout it was sent to. Texting can have moved to another one since: it still goes to that one. */
  const deliver = async (host: BotTextingHost, event: TextEvent, own: State): Promise<void> => {
    const attachments = await download(host, event.files);
    stopIfSetUpAgain(own);
    if (!event.text.trim() && !attachments.length) return;
    if (!own.unread.includes(event.id)) own.unread.push(event.id);
    save();
    try {
      const taken = await host.chat.sendMessage({
        sessionId: host.sessionId,
        text: event.text,
        ...(attachments.length ? { attachments } : {}),
        metadata: { phoneText: { id: event.id } },
        clientSendId: `text:${event.id}`,
        sentByUser: true,
      }, { routeActiveToSteer: true });
      if (taken && "queued" in taken && !taken.queued && taken.reason === "queue_full") throw new Error("the scout has too many messages waiting");
    } catch (error) {
      own.unread = own.unread.filter((id) => id !== event.id);
      own.seen = own.seen.filter((id) => id !== event.id);
      save();
      throw error;
    }
  };

  /** The open question that keeps the chat from taking a message, else null. */
  const blockingRequest = (host: BotTextingHost): PendingInputRequest | null => {
    const request = openRequest(host);
    return request && request.blocking !== false ? request : null;
  };

  /** Last in the line of texts that wait. `own`: the state of the setup it was sent to. */
  const hold = (event: TextEvent, own: State): void => {
    if (state !== own) throw new Error(MOVED);
    state.held = [...state.held, event].slice(-CLOUD_SCOUT_TEXTS_PER_DAY);
    save();
  };
  /** The chat takes no message until `request` is answered: ask it (if it wasn't), and send this one after. */
  const holdBehind = async (botId: BotId, event: TextEvent, request: PendingInputRequest, own: State): Promise<void> => {
    hold(event, own);
    if (state.asked?.itemId !== pendingInputItemId(request)) await ask(botId, request, 0, []);
  };

  /**
   * Sends the scout what waited behind a question, once none is open but the one the newest text `closes`. A text the
   * chat doesn't take is tried again, as often as one that never waited. A chat that doesn't open is no try of a text.
   */
  const sendHeld = async (botId: BotId): Promise<void> => {
    // Another scout is texted now: its texts and their timer are not this one's.
    const own = state;
    if (!currentKey || own.botId !== botId) return;
    stopHeldTimer();
    let host: BotTextingHost;
    try {
      host = await deps.host(botId);
      // Off meanwhile: they wait for the line (`connect`).
      if (!isLive(own)) return;
      state.sessionId = host.sessionId;
      state.hostTries = 0;
      save();
    } catch (error) {
      logger.warn("bots.text_not_taken", { botId, held: true, tried: 0, error: errorText(error) });
      const [first, ...others] = state === own ? state.held : [];
      if (!first) return;
      const wait = HOST_RETRY_MS[state.hostTries];
      state.hostTries += 1;
      if (wait === undefined) Object.assign(state, { hostTries: 0, held: [] });
      save();
      if (wait !== undefined) return releaseHeldSoon(wait);
      for (const { id } of others) markSeen(id);
      // No text brings the chat up any more, and a turn from before a restart may still owe an answer.
      if (currentKey && owesAnswer()) connectLater(botId, CONNECT_RETRY_MS.length - 1, CONNECT_RETRY_MS.at(-1)!);
      await giveUpOn(botId, first.id);
      return;
    }
    try {
      const blocked = (): boolean => {
        const request = blockingRequest(host);
        return request !== null && pendingInputItemId(request) !== state.closes;
      };
      while (state === own && own.held.length && !blocked()) {
        const next = own.held[0]!;
        try {
          await deliver(host, next, own);
        } catch (error) {
          // Its message may have taken it off already (`noteUserMessage`).
          if (!own.held.some((event) => event.id === next.id)) own.held = [next, ...own.held];
          save();
          throw error;
        }
        own.held = own.held.filter((event) => event.id !== next.id);
        tries.delete(next.id);
        save();
      }
    } catch (error) {
      const next = state === own ? state.held[0] : undefined;
      const tried = next ? (tries.get(next.id) ?? 0) + 1 : 0;
      logger.warn("bots.text_not_taken", { botId, held: true, tried, error: errorText(error) });
      if (!next) return;
      tries.set(next.id, tried);
      if (tried >= HANDLE_TRIES) {
        // The person hears it, and the texts behind it go on.
        state.held = state.held.filter((event) => event.id !== next.id);
        save();
        await giveUpOn(botId, next.id);
      }
      if (state === own && own.held.length) releaseHeldSoon();
    }
  };

  const stopHeldTimer = (): void => {
    if (retryHeldTimer) clearTimeout(retryHeldTimer);
    retryHeldTimer = null;
    nextHeldRetryAt = null;
  };
  const releaseHeldSoon = (after: number = HANDLE_RETRY_MS): void => {
    if (disposed || retryHeldTimer) return;
    nextHeldRetryAt = now() + after;
    retryHeldTimer = setTimeout(() => {
      stopHeldTimer();
      // Texting went off or moved meanwhile: they wait for the line (`connect`).
      if (currentKey && state.botId) void releaseHeld(state.botId);
    }, after);
    retryHeldTimer.unref?.();
  };

  /**
   * One at a time. A caller waits for the one under way, then sends what that one had to leave, but for a try that
   * waits for its time: quick texts must not use up the tries of the one before them. One that waits for the chat to
   * open goes now when the caller has it `opened`.
   */
  const releaseHeld = async (botId: BotId, opened = false): Promise<void> => {
    while (releasing) await releasing;
    // The turn would be cut by the move: the texts go with this computer's files.
    if (state.held.length && deps.movingOut?.()) return releaseHeldSoon();
    if (!state.held.length || (retryHeldTimer && !(opened && state.hostTries))) return;
    releasing = sendHeld(botId).finally(() => { releasing = null; });
    await releasing;
  };

  const handle = async (botId: BotId, event: CloudScoutTextEvent): Promise<void> => {
    startTyping(botId);
    const own = state;
    const host = await deps.host(botId);
    if (state !== own) throw new Error(MOVED);
    state.sessionId = host.sessionId;
    state.lastFrom = "text";
    state.lastTextAt = now();
    save();
    const request = openRequest(host);
    if (event.type === "choice") {
      // A tap on an older question changes nothing.
      if (!request || !state.asked || (state.asked.messageId && state.asked.messageId !== event.messageId)) {
        stopTyping();
        await say(botId, "That one's already answered.", `stale:${event.id}`);
        return;
      }
      await takeAnswer(botId, host, request, event.choice.trim(), event.id);
      return;
    }
    const words = event.text.trim();
    own.closes = null;
    if (request) {
      if (words && await takeAnswer(botId, host, request, words, event.id)) return;
      stopIfSetUpAgain(own);
      if (isRedirectablePendingRequest(request) && !mustBeInApp(request)) {
        // As in the chat: a message instead of a yes declines the card and says what to do.
        // One a restart left open is closed by the message itself, with no "no" to the agent.
        if (leftByRestart(host, request)) {
          own.closes = pendingInputItemId(request);
        } else {
          await host.chat.respondToInput({ sessionId: host.sessionId, itemId: pendingInputItemId(request), decision: "decline" });
        }
        own.asked = null;
      } else if (request.blocking !== false) {
        await holdBehind(botId, event, request, own);
        return;
      }
    }
    await releaseHeld(botId, true);
    // An older text made the scout ask meanwhile: this one waits behind that question too.
    // (A card a restart left open is still there, and this message closes it.)
    const asked = blockingRequest(host);
    if (asked && (!request || pendingInputItemId(asked) !== pendingInputItemId(request))) {
      await holdBehind(botId, event, asked, own);
      return;
    }
    // The chat didn't take an older text yet: this one goes after it.
    if (own.held.length) {
      hold(event, own);
      releaseHeldSoon();
      return;
    }
    await deliver(host, event, own);
  };

  const markSeen = (id: string): void => {
    if (state.seen.includes(id)) return;
    state.seen = [...state.seen, id].slice(-SEEN_MAX);
    save();
  };
  /** The chat didn't take this text in any of its tries. */
  const giveUpOn = async (botId: BotId, id: string): Promise<void> => {
    tries.delete(id);
    if (state.botId !== botId) return;
    // No text is left that closes a card, so the next question is asked again.
    if (!state.held.length) state.closes = null;
    markSeen(id);
    stopTyping();
    await say(botId, "Sorry, I couldn't get to that. Try again in a minute.", `failed:${id}`);
  };
  const drainSoon = (): void => {
    retryDrainTimer ??= setTimeout(() => {
      retryDrainTimer = null;
      void drain.drain();
    }, HANDLE_RETRY_MS);
    retryDrainTimer.unref?.();
  };

  const receive = async (request: { rawBody: Buffer; receivedAt?: string }): Promise<{ outcome: string }> => {
    const event = eventOf(request.rawBody);
    if (!event) return { outcome: "ignored" };
    // The turn it starts would be cut by the move: the relay keeps it for whichever computer has the scout after it.
    if (deps.movingOut?.()) {
      drainSoon();
      throw new Error("this computer is moving");
    }
    // Every scout's texts share one hook, and this computer may not have heard yet that texting moved, or was set up again.
    const isOurs = () => event.botId === state.botId && currentKey !== "";
    const known = isOurs();
    const heard = await hear();
    if (!isOurs()) {
      const row = deps.texting();
      // For a scout nobody texts any more: old, and dropped. (Not when it is newer than the row, which can be read a moment too early.)
      if (heard && row?.botId !== event.botId && !(row && event.at && event.at > row.at)) return { outcome: "ignored" };
      // Another computer's now, or not known yet: left on the relay.
      const tried = (tries.get(event.id) ?? 0) + 1;
      tries.set(event.id, tried);
      if (tried < HANDLE_TRIES) drainSoon();
      throw new Error(heard ? "texting moved to another computer" : "the account's scouts couldn't be read");
    }
    if (!known) tries.delete(event.id);
    const botId = state.botId;
    if (!botId || state.seen.includes(event.id)) return { outcome: "ignored" };
    if (event.at) enter(botId, event.at);
    // Sent before texting was set up again, maybe from another phone: old, like what waited here then.
    if (Date.parse(event.at ?? request.receivedAt ?? "") < Date.parse(state.at ?? "")) return { outcome: "ignored" };
    const own = state;
    try {
      await handle(botId, event);
    } catch (error) {
      const tried = (tries.get(event.id) ?? 0) + 1;
      tries.set(event.id, tried);
      logger.warn("bots.text_not_taken", { botId, tried, error: errorText(error) });
      if (tried < HANDLE_TRIES || state !== own) {
        drainSoon();
        // Not taken: the relay keeps it for the retry.
        throw error;
      }
      await giveUpOn(botId, event.id);
    }
    tries.delete(event.id);
    if (state.botId === botId) markSeen(event.id);
    return { outcome: "accepted" };
  };

  const drain = createWebhookRelayDrain({
    listRelayHookIds: () => (hookId ? [hookId] : []),
    readAccountToken: deps.readAccountToken,
    relayBaseUrl: deps.relayBaseUrl,
    fetchImpl: deps.fetchImpl,
    logger,
    receive,
  });

  /* ── The scout's chat, as it happens ── */

  /** Asks for texts the scout never got to. */
  const askAgainFor = (botId: BotId, textIds: string[]): void => {
    const count = textIds.length;
    const newest = state.seen.slice(-count).every((id, index) => id === textIds[index]);
    const which = count > 1 ? (newest ? `your last ${count} texts` : `${count} of your texts`) : newest ? "your last text" : "an earlier text";
    void say(botId, `I missed ${which}. Can you send ${count > 1 ? "them" : "it"} again?`, `missed:${textIds[0]}`);
  };
  /** These no longer wait in Claude's queue. (One it starts on after all is still answered.) */
  const stopWaiting = (texts: Handed[]): void => {
    for (const handed of texts) {
      delete handed.waiting;
      delete handed.older;
    }
  };

  const takeBack = (gone: Handed): void => {
    state.handed = state.handed.filter((handed) => handed !== gone);
    save();
    if (!owed() && !state.unread.length) stopTyping();
  };

  const stopQuietWait = (): void => {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = null;
  };
  const noteTurnRuns = (): void => {
    stopQuietWait();
    if (state.turnIn === runId) return;
    state.turnIn = runId;
    save();
  };
  /** Once the scout has gone quiet: says what a failed turn left unanswered, or asks for the texts that were lost. */
  const waitForQuiet = (botId: BotId): void => {
    const waiting = (): Handed[] => state.handed.filter((handed) => handed.waiting);
    stopQuietWait();
    if (disposed || state.turnIn === runId || (!state.snag && !waiting().length)) return;
    quietTimer = setTimeout(async () => {
      quietTimer = null;
      if (!state.snag) {
        // Texting can start in the middle of a turn, which nothing here told of: Claude still has them then.
        const own = state;
        const busy = await deps.host(botId).then(({ chat }) => chat.isCtoThreadBusy(botId)).catch(() => null);
        if (disposed || state !== own || quietTimer) return;
        // It may live on another computer by now. If not, `connect` waits again.
        if (busy === null && !currentKey) return;
        if (busy || state.turnIn === runId) return waitForQuiet(botId);
      }
      const lost = waiting();
      const { snag } = state;
      stopWaiting(lost);
      state.snag = null;
      save();
      if (snag) void say(botId, `I ran into a problem and couldn't finish that. Here's where I got to: ${linkOf(botId)}`, `${snag}:snag`);
      else if (lost.length) askAgainFor(botId, lost.map(({ textId }) => textId));
      logger.info("bots.text_quiet", { botId, failed: snag !== null, lost: lost.length });
    }, QUIET_MS);
    quietTimer.unref?.();
  };

  const noteUserMessage = (botId: BotId, event: Extract<AgentChatEventEnvelope["event"], { type: "user_message" }>): void => {
    const metadata: AgentChatEventMetadata | null | undefined = event.metadata;
    const read = event.steerId ? steerReachedModel(event.deliveryState) : event.deliveryState !== "queued";
    if (!event.steerId && read) {
      noteTurnRuns();
      message = NOTHING_WRITTEN;
      reaction = null;
      turnReports = Boolean(metadata?.spawnCompletion || metadata?.botReply);
    }
    const textId = metadata?.phoneText?.id;
    if (textId) {
      // In the chat now: a restart before that is noted anywhere else must not send it twice.
      state.held = state.held.filter((held) => held.id !== textId);
      markSeen(textId);
      if (event.steerId && isDroppedSteerDeliveryState(event.deliveryState) && state.unread.includes(textId)) {
        // The turn ended before the scout read it. In DAEX the row offers to send it again; a text can't.
        state.unread = state.unread.filter((id) => id !== textId);
        save();
        askAgainFor(botId, [textId]);
        return;
      }
      if (!read || !state.unread.includes(textId)) return;
      state.unread = state.unread.filter((id) => id !== textId);
      const handed: Handed = { id: event.steerId ?? event.messageId ?? textId, textId, read: true };
      state.handed = [...state.handed, handed].slice(-HANDED_MAX);
      save();
      startTyping(botId);
    } else if (read && !metadata?.pendingInputAnswer && isPersonAuthoredUserMessage(metadata)) {
      state.lastFrom = "app";
      if (event.steerId) state.typedInApp = [...state.typedInApp, event.steerId].slice(-HANDED_MAX);
      // It has a turn of its own, which Codex can report before it. They go on in DAEX, where they see that the last one failed: the answer stays there.
      // (A shell command is `delivered` too, into the turn that runs.)
      const ownTurn = event.deliveryState === "delivered" && !parseCodexUserShellDraft(event.text) && !parseCodexShellSlashCommand(event.text);
      if (!event.steerId || ownTurn || state.turnIn !== runId) state.snag = null;
      save();
    }
  };

  /** Texts still in Claude's queue when this computer's last run ended went with it: the scout never saw them. */
  const askAgainForLost = (botId: BotId): void => {
    const lost = state.handed.filter(({ waiting }) => waiting && waiting !== runId);
    if (!lost.length) return;
    state.handed = state.handed.filter((handed) => !lost.includes(handed));
    save();
    logger.info("bots.text_lost_in_restart", { botId, count: lost.length });
    askAgainFor(botId, lost.map(({ textId }) => textId));
  };

  /**
   * The turn goes on after a message that was a whole answer, and its last message won't repeat it: text it now.
   * Codex says which messages are answers. Elsewhere one the scout ended with no work of its own is, as long as
   * the turn read more texts than it has answered.
   */
  const answerEarly = (botId: BotId): void => {
    const { phase, worked } = message;
    const words = message.text.trim();
    const [answered, ...more] = readTexts();
    if (!message.owed || !words || (phase ? phase === "commentary" : worked || !more.length)) return;
    const key = `early:${message.key}:${message.itemId}`;
    message = NOTHING_WRITTEN;
    // The last message of the turn is an answer too: one text stays owed.
    if (more.length) delete answered!.read;
    save();
    reply(botId, words, key);
  };
  const noteWork = (botId: BotId): void => {
    if (message.phase) answerEarly(botId);
    if (!message.worked) message = { ...message, worked: true };
  };

  const noteDone = (botId: BotId, event: Extract<AgentChatEventEnvelope["event"], { type: "done" }>, key: string): void => {
    // Written after a restart for a turn that only waited on an answer.
    if (event.waitedOnPerson) return;
    const words = message.text.trim();
    const emoji = reaction;
    const answers = owed() || (turnReports && byText());
    message = NOTHING_WRITTEN;
    reaction = null;
    turnReports = false;
    state.turnIn = null;
    if (!state.unread.length) stopTyping();
    if (event.status === "completed") {
      if (answers && words) reply(botId, words, key);
      else if (answers && emoji) void say(botId, emoji, key);
      // A turn that says nothing (DAEX making room in the conversation) answers no failed one.
      if (words || emoji) state.snag = null;
      if (answers) logger.info("bots.text_answered", { botId, chars: words.length });
    } else if (event.status === "interrupted") {
      // The person pressed Stop in DAEX, on what waited behind this turn too. (A restart ends no turn here: what is `read` stays for the turn that goes on.)
      state.snag = null;
      stopWaiting(state.handed.filter(({ older }) => !older));
    } else if (owed()) {
      // A report's own failure isn't something the person asked about by text.
      state.snag = key;
    }
    state.due = false;
    // Its texts are done with, but stay known: one handed over as the turn ended is still to be queued and started on.
    stopWaiting(readTexts());
    for (const handed of state.handed) {
      delete handed.read;
      if (handed.waiting) handed.older = true;
    }
    save();
    waitForQuiet(botId);
  };

  /** Every event of the chat services here; returns at once for any chat but the texted scout's. Heard without a line too: a turn that ends then must not leave its answer owed to the next one. */
  const noteEvent = (envelope: AgentChatEventEnvelope): void => {
    const botId = state.botId;
    if (!botId || envelope.sessionId !== state.sessionId || !isParentVisibleTranscriptEnvelope(envelope)) return;
    const { event } = envelope;
    switch (event.type) {
      case "user_message":
        noteUserMessage(botId, event);
        return;
      case "status":
        // A retry can start with no message of its own.
        if (event.turnStatus === "started") noteTurnRuns();
        return;
      case "command_lifecycle": {
        const handed = state.handed.find(({ id }) => id === event.steerId || id === event.commandUuid);
        if (!handed) {
          // The same, for one that waited in Claude's queue.
          if (event.status === "started" && state.typedInApp.includes(event.steerId ?? "") && state.turnIn !== runId) {
            noteTurnRuns();
            state.snag = null;
            save();
          }
          return;
        }
        if (event.status === "cancelled" || event.status === "discarded") return takeBack(handed);
        if (event.status === "queued") {
          handed.waiting = runId;
          // The message that starts a turn passes through the queue as well: that turn is its own.
          if (event.steerId) delete handed.read;
          // Handed over just as the last turn ended: no `done` comes for it if Claude ends now.
          waitForQuiet(botId);
        } else if (event.status === "started") {
          noteTurnRuns();
          stopWaiting([handed]);
          handed.read = true;
          startTyping(botId);
        }
        save();
        return;
      }
      case "text": {
        const id = event.messageId ?? event.itemId ?? "";
        if (event.phase === "partial_answer" && id.startsWith(CTO_INTERIM_REPLY_ID_PREFIX)) {
          // `replyNow`: an answer in the middle of the work.
          if (owed() || state.unread.length) reply(botId, event.text, `now:${id}`);
          return;
        }
        // Two Codex messages in a row can share an id; their items still differ. The label of either says it is
        // Codex: a message can start with none of its own yet.
        const nextItem = Boolean(event.itemId && message.itemId && event.itemId !== message.itemId);
        if (message.worked || (nextItem && (event.phase || message.phase)) || (id && message.key && id !== message.key)) {
          answerEarly(botId);
          message = { key: id, itemId: event.itemId ?? "", text: "", worked: false, owed: owed() };
        }
        message = {
          ...message,
          key: message.key || id,
          itemId: event.itemId ?? message.itemId,
          // Codex can label a message as late as its last words.
          phase: event.phase ?? message.phase,
          text: `${message.text}${nextItem && message.text ? "\n\n" : ""}${event.text}`,
        };
        return;
      }
      case "tool_call":
        if (event.parentItemId) return;
        // Claude names the message a call belongs to. A later message's call: this one ended without any.
        if (event.messageId && message.key && event.messageId !== message.key) answerEarly(botId);
        noteWork(botId);
        return;
      case "command":
      case "file_change":
      case "web_search":
        if (startedWork.has(event.itemId)) return;
        if (startedWork.size >= STARTED_WORK_MAX) startedWork.clear();
        startedWork.add(event.itemId);
        noteWork(botId);
        return;
      case "system_notice": {
        // The person took it back in DAEX. ("Delivering your queued message..." names one too.)
        if (!event.steerId || !/^Queued message cancelled\b/.test(event.message)) return;
        const handed = state.handed.find(({ id, waiting }) => id === event.steerId && waiting);
        if (handed) takeBack(handed);
        return;
      }
      case "user_message_reaction":
        reaction = event.emoji;
        return;
      case "approval_request":
      case "structured_question":
        askSoon(botId);
        return;
      case "pending_input_resolved":
        if (state.asked?.itemId === event.itemId) {
          state.asked = null;
          save();
        }
        // Another may wait behind it; texts held for it can go now.
        askSoon(botId);
        void wait(ASK_DELAY_MS * 2).then(() => releaseHeld(botId, true));
        return;
      case "done":
        noteDone(botId, event, `done:${event.turnId}:${envelope.sequence ?? 0}`);
        return;
      default:
    }
  };

  /* ── The line ── */

  function stopLine(): void {
    if (connectTimer) clearTimeout(connectTimer);
    connectTimer = null;
    lineTry += 1;
    connecting = false;
    hookId = null;
    drain.stop();
    stopTyping();
  }

  const connectLater = (botId: BotId, attempt: number, wait: number): void => {
    if (connectTimer) clearTimeout(connectTimer);
    connectTimer = setTimeout(() => void connect(botId, attempt), wait);
    connectTimer.unref?.();
  };
  /** Lets go of the line and asks for it again, while the row still names a scout here. */
  function reconnect(wait: number): void {
    stopLine();
    if (currentKey && state.botId) connectLater(state.botId, 1, wait);
  }

  async function connect(botId: BotId, attempt = 0): Promise<void> {
    const own = (lineTry += 1);
    connecting = true;
    try {
      const api = await deps.api();
      if (!api) throw new Error("signed out");
      const answer = await api.connectScoutTexts(botId);
      if (own !== lineTry) return;
      // The server says this scout isn't the one texted. True for good, or a setup still being saved there.
      if (!answer?.hookId || (answer.at && state.at && answer.at < state.at)) {
        const wait = CONNECT_RETRY_MS[attempt];
        if (wait !== undefined) connectLater(botId, attempt + 1, wait);
        return;
      }
      if (answer.at) {
        // Set up again while this computer slept or was signed out: nothing kept here is for that one.
        enter(botId, answer.at);
      } else {
        // The server doesn't know when: what is kept goes out only once the account was read.
        const heard = await hear();
        if (own !== lineTry) return;
        if (!heard) throw new Error("the account's scouts couldn't be read");
      }
      hookId = answer.hookId;
      logger.info("bots.texting_connected", { botId });
      drain.start();
      flushOutgoing(botId);
      askAgainForLost(botId);
      waitForQuiet(botId);
      // A restart can close a question, or ask it again before this line is up: ask what is open now, or send what waited behind it.
      if (state.asked || state.held.length) askSoon(botId);
      // Before the read below: when the chat doesn't open, these have tries of their own, and in the end the person hears it.
      const timer = connectTimer;
      await releaseHeld(botId);
      // (Another connect is on its way when the last of those tries failed, or the line was let go meanwhile.)
      if (own !== lineTry || connectTimer !== timer) return;
      // The chat this scout has now: its turns may already owe an answer from before a restart.
      // (While texts wait for a chat that doesn't open, their own tries bring it up.)
      if (owesAnswer() && !(state.held.length && state.hostTries)) {
        const { sessionId } = await deps.host(botId);
        if (state.botId === botId) state.sessionId = sessionId;
      }
    } catch (error) {
      if (own !== lineTry) return;
      logger.warn("bots.texting_connect_failed", { botId, attempt, error: errorText(error) });
      connectLater(botId, attempt + 1, CONNECT_RETRY_MS[Math.min(attempt, CONNECT_RETRY_MS.length - 1)]!);
    } finally {
      if (own === lineTry) connecting = false;
    }
  }

  /** Nobody can text a scout that is gone: its number goes back. Any of the person's computers does it, since the scout's own may be gone with it. */
  const giveBack = (botId: BotId, attempt = 0): void => {
    if (disposed || (attempt === 0 && givingBack === botId)) return;
    givingBack = botId;
    deps.api().then(async (api) => {
      if (!api) throw new Error("signed out");
      await api.turnOffScoutTexts(botId);
    }).catch((error: unknown) => {
      logger.warn("bots.texting_not_turned_off", { botId, attempt, error: errorText(error) });
      setTimeout(() => {
        if (deps.texting()?.botId === botId) giveBack(botId, attempt + 1);
      }, CONNECT_RETRY_MS[Math.min(attempt, CONNECT_RETRY_MS.length - 1)]!).unref?.();
    });
  };

  /** Nothing from before is for what comes now. (What was taken from the relay stays known: it can give a text again.) */
  const startFresh = (botId: BotId, at: string | null): void => {
    state = { ...freshState(botId), at, seen: state.botId === botId ? state.seen : [] };
    save();
    message = NOTHING_WRITTEN;
    reaction = null;
    turnReports = false;
    startedWork.clear();
    tries.clear();
    lastSend = { at: null, failed: null };
    leaving = new Map();
    // Each would keep the next one's from being set.
    stopHeldTimer();
    stopQuietWait();
    if (askTimer) clearTimeout(askTimer);
    askTimer = null;
    if (outgoingTimer) clearTimeout(outgoingTimer);
    outgoingTimer = null;
    nextOutgoingRetryAt = null;
  };

  /**
   * Makes `state` that of the setup made at `at`, with nothing from an older one. One that is of a newer setup
   * stays: the account's row can be read late, and what the server says of a setup can be older than the last row.
   */
  function enter(botId: BotId, at: string): void {
    if (state.botId === botId && state.at !== null && state.at >= at) return;
    // Written by 1.2.154-beta.4 or older, which didn't keep `at`: it is this setup's when a text came since.
    const made = Date.parse(at);
    if (state.botId === botId && state.at === null && state.lastTextAt >= made) {
      state.at = at;
      state.outgoing = state.outgoing.filter((entry) => entry.at >= made);
      save();
      return;
    }
    startFresh(botId, at);
  }

  /** Reads the account's scouts now. False when it couldn't: what this computer knows still holds. */
  async function hear(): Promise<boolean> {
    const heard = await deps.pull().catch(() => false);
    refresh();
    return heard;
  }

  /** The account's scouts changed (or this brain started): connect, move or stop. Cheap when nothing did. */
  function refresh(): void {
    if (disposed) return;
    const row = deps.texting();
    const deleted = row !== null && deps.isDeleted(row.botId);
    const here = row && !deleted && deps.isHere(row.botId) ? row : null;
    const key = here ? `${here.botId}|${here.at}` : "";
    if (deleted) giveBack(row.botId);
    if (!row || here || state.at === null) {
      if (leftTimer) clearTimeout(leftTimer);
      leftTimer = null;
    } else {
      // Texted on another computer now. (Signed out, there is no row, and what is kept waits for the sign-in.)
      leftTimer ??= setTimeout(() => {
        leftTimer = null;
        // It came here with a move and its home is written next: not one that left.
        if (deps.arriving?.()) return refresh();
        if (state.botId) startFresh(state.botId, null);
      }, LEFT_MS);
      leftTimer.unref?.();
    }
    if (key === currentKey) return;
    currentKey = key;
    stopLine();
    if (!here) return;
    enter(here.botId, here.at);
    void connect(here.botId);
  }

  /* ── What the scout itself can do about it ── */

  /** `daex scouts texting`: what works, what doesn't and what to do, for any scout hosted here. */
  const report = async (botId: BotId): Promise<ScoutTextingReport> => {
    const api = await deps.api();
    const texts = api ? await api.scoutTexts().catch(() => null) : null;
    const texted = Boolean(currentKey) && state.botId === botId;
    if (texts?.state === "on" && texts.botId === botId && !(texted && hookId)) {
      // On, but not picked up here: hear the newest row and ask for the line now, not at the next retry.
      void deps.pull().catch(() => false).then(() => {
        refresh();
        if (currentKey && !hookId && !connecting) reconnect(0);
      });
    }
    return scoutTextingReport({
      botId,
      texts,
      here: {
        pickingUp: texted && hookId !== null,
        lastSentAt: texted ? lastSend.at : null,
        sendFailed: texted ? lastSend.failed : null,
        waitingOnAnswer: texted && state.asked !== null,
      },
    });
  };

  const textsOn = async (botId: BotId): Promise<boolean> => {
    const texts = await (await deps.api())?.scoutTexts();
    return texts?.state === "on" && texts.botId === botId;
  };

  /**
   * `daex scouts texting setup`: a card in the scout's chat with the whole
   * setup on it. The person's own app does each step, so the scout never
   * handles the number; this only waits, and closes the card once it is on.
   */
  const setUp = (botId: BotId, name: string, timeoutMs?: number): Promise<ScoutTextingSetupResult> => joinInFlight(setups, botId, async () => {
    const before = await report(botId);
    if (before.texting === "on" || before.texting === "not_available" || before.texting === "unknown") return { status: before.texting, next: before.next };
    const host = await deps.host(botId);
    const cardOf = () => host.chat.listPendingInputs({ sessionId: host.sessionId }).requests
      .find((request) => readScoutTextingRequestCard(request)?.botId === botId);
    let checking = false;
    const poll = setInterval(() => {
      if (checking || disposed) return;
      checking = true;
      textsOn(botId).then(async (on) => {
        const card = on ? cardOf() : undefined;
        if (card) {
          await host.chat.respondToDaexCard({ sessionId: host.sessionId, itemId: pendingInputItemId(card), decision: "accept", answers: { [SCOUT_TEXTING_QUESTION_ID]: [SCOUT_TEXTING_DONE_VALUE] } });
        }
      }).catch((error: unknown) => logger.warn("bots.texting_setup_check_failed", { botId, error: errorText(error) })).finally(() => { checking = false; });
    }, SETUP_POLL_MS);
    poll.unref?.();
    try {
      const answer = await host.chat.requestChatInput({
        chatSessionId: host.sessionId,
        title: `Text ${name} from iMessage`,
        body: "Enter your iPhone's number, then send the first text.",
        timeoutMs: cardTimeoutMs({ timeoutMs }),
        allowsFreeform: false,
        eventDescription: `Text ${name} from iMessage`,
        providerMetadata: { [SCOUT_TEXTING_REQUEST_METADATA_KEY]: { botId, name } },
        beforeAccept: async () => {
          if (!await textsOn(botId)) throw new Error("Send the first text from your iPhone, then try again.");
        },
        questions: [{
          id: SCOUT_TEXTING_QUESTION_ID,
          header: "Texting",
          // What an app too old for the card, a notification, and `daex chat pending` show.
          question: `Enter your iPhone's number here, then send the first text. No box for it? Update ${BRAND.NAME}.`,
          allowsFreeform: false,
          options: [{ label: "Done", value: SCOUT_TEXTING_DONE_VALUE, recommended: true }],
        }],
      });
      if (answer.timedOut) return { status: "timed_out", next: "Nobody finished the card. Leave it, and offer again only if they bring it up." };
      if (cardWasDeclined(answer)) return { status: "declined", next: "They closed the card. Don't raise it again unless they ask." };
      return { status: "on", next: "Texting is on, and you already texted them a hello and your contact card. Tell them in one line that they can text you now." };
    } finally {
      clearInterval(poll);
    }
  });

  return {
    refresh,
    noteEvent,
    report,
    setUp,
    /** The relay hook this computer's texts wait on: a DAEX Cloud computer at rest wakes for it. */
    hookId: (): string | null => hookId,
    /** When a text that waits, in or out, is next tried (soon while a reply is in flight), so a cloud computer doesn't sleep before it goes. */
    nextWakeAt: (): number | null => {
      if (disposed || !currentKey) return null;
      const held = state.held.length ? nextHeldRetryAt : null;
      if (!state.outgoing.length) return held;
      return Math.min(nextOutgoingRetryAt ?? now() + 1_000, held ?? Infinity);
    },
    /**
     * `daex scouts text` from the scout's own chat. Null when that chat isn't
     * the texted scout's here.
     */
    async sendFromScout(sessionId: string, args: { text: string; filePath: string | null }): Promise<{ sent: true } | null> {
      const { botId } = state;
      if (!currentKey || !botId) return null;
      state.sessionId ??= (await deps.host(botId)).sessionId;
      if (state.sessionId !== sessionId) return null;
      const key = `scout:${now()}`;
      const bubbles = textBubbles(args.text, linkOf(botId));
      if (args.filePath) {
        const stat = await fs.promises.stat(args.filePath).catch(() => null);
        if (!stat?.isFile()) throw new Error(`There's no file at ${args.filePath}.`);
        if (stat.size > CLOUD_SCOUT_TEXT_FILE_MAX_BYTES) throw new Error("That file is over 8 MB, too large to text.");
        const name = path.basename(args.filePath);
        const contentType = attachmentMimeTypeForPath(name);
        const dataBase64 = (await fs.promises.readFile(args.filePath)).toString("base64");
        if (!went(await send({ botId, kind: "file", name, contentType, dataBase64, key: `${key}:file` }))) throw new Error("That file couldn't be texted. Try again in a minute.");
      }
      for (const [index, text] of bubbles.entries()) {
        if (!went(await send({ botId, kind: "text", text, key: `${key}:${index}` }))) throw new Error("That couldn't be texted. Try again in a minute.");
      }
      return { sent: true };
    },
    dispose(): void {
      disposed = true;
      currentKey = "";
      nextOutgoingRetryAt = null;
      stopLine();
      for (const timer of [retryDrainTimer, retryHeldTimer, quietTimer, askTimer, outgoingTimer, leftTimer]) if (timer) clearTimeout(timer);
    },
  };
}

export type BotTexting = ReturnType<typeof createBotTexting>;
