/**
 * The account's one question: "Can agents use DAEX Cloud?" (Linux computers).
 *
 * One card per conversation: a helper's ask shows in its Lead's chat, and a
 * second ask joins the open card. "Only this time" covers the one start on the
 * card; the others ask again. A start waits a moment for the answer, then
 * the agent goes on with other work and hears the answer when it comes. "Yes"
 * and "no" are the account's (`cloudAlwaysAllow.ts`), so they close the same
 * question in every chat, also when they were given on another device. A
 * closed card is not a no.
 *
 * "Only this time" is a record (`CloudUseAnswer`), bound to what the person
 * saw: the account, the account's last "no" when the card opened, the exact
 * start, its price, and an end time. A start claims it: one locked step finds,
 * checks and removes it, and with no claim DAEX asks again. A start that waited
 * on the card first reads the price once more. A "yes" for every
 * agent is saved only while that last "no" is still the last one, and covers
 * every size: its record only remembers the size the person picked, and the
 * agent hears that size too. A no is always saved.
 *
 * Process-level state: every project's `cloud` actions in one brain share it.
 * The records are on disk, so a restart keeps them.
 */
import { createHash } from "node:crypto";
import { APPLE_PLAN_REPLACED } from "../../../shared/applePlan";
import { cloudAgentUseAnswerOf, cloudLinuxLastNoAt, type CloudAlwaysAllow } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import {
  CLOUD_LANE_APPROVAL_QUESTION_ID,
  CLOUD_USE_NO_VALUE,
  CLOUD_USE_SIZE_QUESTION_ID,
  readCloudLaneApprovalCard,
} from "../../../shared/cloudLaneApprovalCard";
import type { PendingInputRequest } from "../../../shared/types/chat";
import { AdeExpectedError } from "../../../shared/expectedError";
import { updateCredentialKeySync, type UpdatableCredentialStore } from "../../../shared/updateCredentialKey";
import { getErrorMessage } from "../shared/utils";
import type { CloudLogger } from "./cloudProvider";

/** How long a start waits on the card before its agent goes on. */
const ASK_WAIT_MS = 20_000;
/** A session DAEX can't tell later (a tracked CLI) reads the answer from this wait, or runs the command again. */
const ASK_WAIT_UNTOLD_MS = 90_000;
/** A closed card stays closed this long, or until the person writes. */
const CLOSED_HOLD_MS = 10 * 60_000;
/** How long an answer waits for the agent to run its command again. */
const ANSWER_MS = 60 * 60_000;
const ANSWERS_MAX = 100;
const ANSWERS_KEY = "cloud.use_answers.v1";
/** An open question looks for an answer given on another device: often at first, then rarely. */
const LOOK_MS = 30_000;
const LOOK_LATER_MS = 5 * 60_000;
const LOOK_OFTEN_FOR_MS = 10 * 60_000;

/** What the question needs from the chats. Every read resolves: a chat it can't reach rests and can't be told. */
export type CloudUseChats = {
  /** The chat the person talks to: a helper's Lead when this brain holds it, else the chat itself. */
  rootOf(chatSessionId: string): Promise<string>;
  /** The chat's running turn, or null while it rests. */
  turnOf(chatSessionId: string): Promise<string | null>;
  /** False for a session with no chat (a tracked CLI). */
  canTell(chatSessionId: string): Promise<boolean>;
  /** A note for the agent's next turn, which starts by itself once the chat is idle. */
  tell(chatSessionId: string, note: string): Promise<void>;
  /** A note for the agent's next turn, whenever that is. */
  note(chatSessionId: string, note: string): Promise<void>;
  /** Closes a card a restart left open with nobody behind it. */
  closeStale(chatSessionId: string): Promise<void>;
};

export type CloudUseCardResponse = { decision: string; answers: Record<string, string[]>; byPerson?: boolean };

/** What the start may do. `size`: the person changed it on the card. */
export type CloudUseOutcome =
  | { state: "go"; size: string | null }
  | { state: "waiting" | "no" | "closed" | "unchecked"; message: string };

/** The person's answer to one card, until the start it is for uses it. */
export type CloudUseAnswer = {
  /** The account's mark (`cloudUseAccountMark`). */
  account: string;
  /** The asking chat and its exact start (`cloudUseKeyOf`: what it runs, why, where, its size and price). */
  chat: string;
  key: string;
  /** The size the person picked on the card; null: as asked. */
  size: string | null;
  /** What that size cost on the card. A picked size never moves up by itself, so its price is all there is to it. */
  price: string | null;
  /** "Only this time": it lets this one start. Else the account's yes does, and only the size is from here. */
  once: boolean;
  /** The account's last "no" when the card opened. Another one since ends the answer. */
  lastNoAt: number | null;
  until: number;
};
/** Where the answers outlive a restart: this computer's encrypted store. */
export type CloudUseAnswerStore = () => UpdatableCredentialStore;

/** The account's answer is newer than a card: yes, no, or no answer again after a no ("changed"). */
export type CloudUseNewer = "yes" | "no" | "changed";
export type CloudUseSaved = "saved" | "failed" | { newer: CloudUseNewer };
type Save = (answer: "yes" | "no", lastNoAt: number | null) => Promise<CloudUseSaved>;

type Answer = "yes" | "once" | "no" | "closed" | "changed" | "tagged";
type Settled = { answer: Answer; size: string | null };
type Start = { waiting: number; turn: string | null };
type Open = {
  root: string;
  openedAt: number;
  /** The account's last "no" when it opened. */
  lastNoAt: number | null;
  /** The start on the card: its size and "Only this time" are for this one alone. */
  owner: { chatSessionId: string; key: string };
  askers: Map<string, Map<string, Start>>;
  chats: CloudUseChats;
  result: Promise<Settled>;
  /** Whether a tag the person typed since covers the start on the card. */
  tagged: () => boolean;
  /** Closes the card: the account's answer came from somewhere else. */
  close: ((answer: CloudUseNewer | "tagged") => void) | null;
};
/** A card a restart left open with nobody behind it, by its chat. */
type Restored = { openedAt: number; lastNoAt: number | null; isOpen: () => boolean; close: (answer: CloudUseNewer) => void };
type Account = {
  open: Map<string, Open>;
  restored: Map<string, Restored>;
  /** Conversations whose person closed the card, until when. */
  closed: Map<string, number>;
  /** When the person last wrote about the cloud in a conversation. */
  mentioned: Map<string, number>;
  look: ReturnType<typeof setTimeout> | null;
};

const accounts = new Map<string, Account>();

function accountOf(scope: string): Account {
  let account = accounts.get(scope);
  if (!account) {
    account = { open: new Map(), restored: new Map(), closed: new Map(), mentioned: new Map(), look: null };
    accounts.set(scope, account);
  }
  return account;
}

/** What the account says since a card opened with `lastNoAt`; null while the card's question still stands. */
export function cloudUseNewerThan(value: CloudAlwaysAllow, lastNoAt: number | null): CloudUseNewer | null {
  const answer = cloudAgentUseAnswerOf(value);
  if (answer === "yes") return "yes";
  if (cloudLinuxLastNoAt(value) === lastNoAt) return null;
  return answer === "no" ? "no" : "changed";
}

/** Answers this computer's store refused: only this process knows them. */
let unkept: CloudUseAnswer[] = [];

/** The answers in the store that still hold. */
function keptAnswers(raw: string | null | undefined, now: number): CloudUseAnswer[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return (Array.isArray(parsed) ? parsed as CloudUseAnswer[] : [])
      // One that claims to last longer than any answer does was written by another clock.
      .filter((entry) => typeof entry?.until === "number" && entry.until > now && entry.until <= now + ANSWER_MS);
  } catch {
    return [];
  }
}

const remember = <T>(map: Map<string, T>, key: string, value: T): void => {
  map.delete(key);
  map.set(key, value);
  if (map.size > 400) map.delete(map.keys().next().value!);
};

const SETTINGS = `Settings › ${BRAND.CLOUD_NAME}`;

export const CLOUD_USE_NO_MESSAGE =
  `The person said agents use only the person's own computers, so nothing started on ${BRAND.CLOUD_NAME}. Use those computers (daex machines list --projects --text) and don't ask again. It changes only when the person asks for the cloud in this chat, or in ${SETTINGS}.`;
const CLOSED_MESSAGE =
  `The person closed the question about ${BRAND.CLOUD_NAME} without an answer, so nothing started. Go on with the person's own computers or other work, and don't ask again until they write.`;
const waitingMessage = (told: boolean): string =>
  `Nothing started yet: ${BRAND.NAME} asked the person if agents can use ${BRAND.CLOUD_NAME}, and the question is open. Don't wait for it. Go on with the person's own computers or other work. ${told ? `${BRAND.NAME} tells you the answer.` : "Run the command again later to read the answer."}`;
const NOT_THIS_ONE_MESSAGE =
  `The person said yes to one other start on ${BRAND.CLOUD_NAME}, only that time, so yours did not run. If it still helps, run its command again and ${BRAND.NAME} asks them.`;
const CHANGED_MESSAGE =
  `The person's answer about ${BRAND.CLOUD_NAME} changed somewhere else while this question was open, so nothing started. If it still helps, run the command again and ${BRAND.NAME} asks them.`;
const TAGGED_MESSAGE =
  `The person tagged ${BRAND.CLOUD_NAME} in the chat while this question was open, so it closed. Nothing started yet: run the command again if it still helps.`;
export const CLOUD_USE_UNCHECKED_MESSAGE =
  `${BRAND.NAME} couldn't check the person's answer on their account just now, so nothing started. Run the command again in a moment.`;
const PRICE_CHANGED_MESSAGE =
  `The price on ${BRAND.CLOUD_NAME} changed while the question was open, so nothing started. Run the command again and ${BRAND.NAME} asks the person with the new price.`;
/** `size`: the one the person picked. The answer is for the same command, whatever starts: another option would be another start. */
const yesMessage = (once: boolean, size: string | null): string =>
  `The person said yes to ${BRAND.CLOUD_NAME}${once ? ", for this one time" : ": agents can use it when they need it"}. Your earlier start did not run. Run its command again if it still helps.${size ? ` It starts at the size they picked (${size}): leave the command as it was.` : ""}`;

/** Which account a card is for, without its id: chats are read by more than their owner. */
export const cloudUseAccountMark = (scope: string): string => createHash("sha256").update(scope).digest("hex").slice(0, 16);

/** The question for one account. `scope`: the account's id. `store`: where answers outlive a restart. */
export function cloudUseQuestionOf(scope: string, store: CloudUseAnswerStore | null, logger: CloudLogger, now: () => number = Date.now) {
  const account = accountOf(scope);
  const mark = cloudUseAccountMark(scope);
  const isFor = (entry: CloudUseAnswer, chat: string, key: string): boolean => entry.account === mark && entry.chat === chat && entry.key === key;

  /** Keeps the answer for this start in place of an older one. */
  const keep = (answer: Omit<CloudUseAnswer, "account" | "until">): void => {
    const entry: CloudUseAnswer = { ...answer, account: mark, until: now() + ANSWER_MS };
    const others = (entries: CloudUseAnswer[]) => entries.filter((other) => !isFor(other, entry.chat, entry.key));
    unkept = others(unkept);
    try {
      if (store) {
        updateCredentialKeySync(store(), ANSWERS_KEY, (raw) => JSON.stringify([...others(keptAnswers(raw, now())), entry].slice(-ANSWERS_MAX)));
        return;
      }
    } catch (error) {
      logger.warn?.("cloud.use_answer_keep_failed", { error: getErrorMessage(error) });
    }
    unkept = [...unkept, entry].slice(-ANSWERS_MAX);
  };

  /** Whether "Only this time" waits for this very start, while the account's last "no" is still the one the person saw. */
  const hasOnce = (chat: string, key: string, lastNoAt: number | null): boolean => {
    let kept: CloudUseAnswer[] = [];
    try {
      kept = keptAnswers(store?.().getSync(ANSWERS_KEY), now());
    } catch (error) {
      logger.warn?.("cloud.use_answer_read_failed", { error: getErrorMessage(error) });
    }
    return [...unkept, ...kept].some((entry) => entry.once && isFor(entry, chat, key) && entry.until > now() && entry.lastNoAt === lastNoAt);
  };

  /**
   * Uses the answer for this start up: found, checked and removed in one
   * locked step, so of all processes only the one that gets it may start.
   * `priceOf`: what a size costs now. "Only this time" at another price is no
   * answer. Null: there is none, or it couldn't be removed.
   */
  const claim = (chat: string, key: string, lastNoAt: number | null, priceOf: (size: string) => string | null): CloudUseAnswer | null => {
    const counts = (entry: CloudUseAnswer): boolean => isFor(entry, chat, key) && entry.until > now() && entry.lastNoAt === lastNoAt
      && (!entry.once || !entry.size || entry.price === priceOf(entry.size));
    const here = unkept.find(counts);
    if (here) {
      unkept = unkept.filter((entry) => entry !== here);
      return here;
    }
    let claimed: CloudUseAnswer | null = null;
    try {
      if (store) {
        updateCredentialKeySync(store(), ANSWERS_KEY, (raw) => {
          const kept = keptAnswers(raw, now());
          claimed = kept.find(counts) ?? null;
          return claimed ? JSON.stringify(kept.filter((entry) => entry !== claimed)) : undefined;
        });
      }
    } catch (error) {
      logger.warn?.("cloud.use_answer_claim_failed", { error: getErrorMessage(error) });
      return null;
    }
    return claimed;
  };

  /**
   * Turns the person's click into the account's answer, and keeps its record
   * for the start on the card. A yes the account didn't take counts for that
   * one start. A card with no start key names no start: that one asks again.
   */
  const conclude = async (
    settled: Settled,
    start: Pick<CloudUseAnswer, "chat" | "lastNoAt"> & { key: string | null; priceOf: (size: string) => string | null },
    save: Save,
  ): Promise<Settled> => {
    const { chat, key, lastNoAt, priceOf } = start;
    const { answer, size } = settled;
    if (answer === "no") await save("no", lastNoAt);
    if (answer !== "yes" && answer !== "once") return settled;
    const saved = answer === "yes" ? await save("yes", lastNoAt) : "failed";
    if (typeof saved === "object") return { answer: saved.newer, size: null };
    const once = saved === "failed";
    if (key) keep({ chat, key, size, price: size ? priceOf(size) : null, once, lastNoAt });
    return { answer: once ? "once" : "yes", size };
  };

  const tell = async (chats: CloudUseChats, chatSessionId: string, { answer, size }: Settled, covered = true): Promise<void> => {
    try {
      if (!(await chats.canTell(chatSessionId))) return;
      if (answer === "closed") await chats.note(chatSessionId, CLOSED_MESSAGE);
      else if (answer === "changed") await chats.tell(chatSessionId, CHANGED_MESSAGE);
      else if (answer === "tagged") await chats.tell(chatSessionId, TAGGED_MESSAGE);
      else await chats.tell(chatSessionId, answer === "no" ? CLOUD_USE_NO_MESSAGE : covered ? yesMessage(answer === "once", size) : NOT_THIS_ONE_MESSAGE);
    } catch (error) {
      logger.warn?.("cloud.use_question_tell_failed", { chatSessionId, error: getErrorMessage(error) });
    }
  };

  const isOwner = (entry: Open, chatSessionId: string, key: string): boolean =>
    entry.owner.chatSessionId === chatSessionId && entry.owner.key === key;

  /** Hands the answer to every start nobody waits on any more. */
  const settle = (entry: Open, settled: Settled): void => {
    account.open.delete(entry.root);
    if (settled.answer === "closed") remember(account.closed, entry.root, now() + CLOSED_HOLD_MS);
    else account.closed.delete(entry.root);
    for (const [chatSessionId, starts] of entry.askers) {
      // Read now: a start that waits takes its answer before the turn below is known.
      const asked = [...starts].map(([key, start]) => ({ key, turn: start.turn, waited: start.waiting > 0 }));
      void (async () => {
        const turn = await entry.chats.turnOf(chatSessionId);
        // A turn the person stopped, or that ended, left its command with nobody to read it.
        const unread = asked.filter((start) => !start.waited || start.turn !== turn);
        const own = unread.some(({ key }) => isOwner(entry, chatSessionId, key));
        if (unread.length) await tell(entry.chats, chatSessionId, own ? settled : { ...settled, size: null }, settled.answer !== "once" || own);
      })();
    }
  };

  /** The account's own answer, as just read or saved: it closes every open question it answers. A copy the account didn't confirm closes none. */
  const noteAccount = (value: CloudAlwaysAllow | null | undefined): void => {
    if (!value || value.fallback === true) return;
    for (const entry of [...account.open.values(), ...account.restored.values()]) {
      const newer = cloudUseNewerThan(value, entry.lastNoAt);
      if (newer) entry.close?.(newer);
    }
  };

  const lookLater = (read: () => Promise<CloudAlwaysAllow>): void => {
    for (const [sessionId, card] of account.restored) if (!card.isOpen()) account.restored.delete(sessionId);
    const cards = [...account.open.values(), ...account.restored.values()];
    if (account.look || !cards.length) return;
    const youngest = Math.max(...cards.map((entry) => entry.openedAt));
    account.look = setTimeout(() => {
      account.look = null;
      void read().then(noteAccount, () => undefined).then(() => lookLater(read));
    }, now() - youngest < LOOK_OFTEN_FOR_MS ? LOOK_MS : LOOK_LATER_MS);
    account.look.unref?.();
  };

  /**
   * Asks, or joins the open card. `save` keeps the person's yes or no on the
   * account; when it couldn't, the answer counts for this one start. A yes
   * starts nothing before the account itself confirms it (`read`).
   */
  const ask = async (input: {
    chatSessionId: string;
    /** The same start keeps its key when the agent runs its command again. */
    key: string;
    chats: CloudUseChats;
    current: CloudAlwaysAllow | null;
    read: () => Promise<CloudAlwaysAllow>;
    save: Save;
    post: (card: { root: string; signal: AbortSignal }) => Promise<CloudUseCardResponse>;
    /** The size on the card: the answer's size counts only when it is another one. */
    size: string | null;
    /** What a size costs on the card. */
    priceOf: (size: string) => string | null;
    /** Whether the start, at the size the person picked, still costs what the card said. Null: the account can't be read. */
    samePrice: (size: string | null) => Promise<boolean | null>;
    /** False once another account is signed in: an answer to this one's card then counts for nobody. */
    sameAccount: () => boolean;
    tagged: () => boolean;
  }): Promise<CloudUseOutcome> => {
    const { chatSessionId, key, chats, priceOf } = input;
    const [root, turn, told] = await Promise.all([chats.rootOf(chatSessionId), chats.turnOf(chatSessionId), chats.canTell(chatSessionId)]);
    const heldUntil = account.closed.get(root) ?? 0;
    let entry = account.open.get(root);
    if (!entry && heldUntil > now()) return { state: "closed", message: CLOSED_MESSAGE };
    // The agent already knows the question is open: the same start again, or its next one, hears so at once.
    const known = entry?.askers.get(chatSessionId);
    if (known && [...known.values()].some((start) => start.waiting === 0)) {
      known.set(key, { waiting: known.get(key)?.waiting ?? 0, turn });
      return { state: "waiting", message: waitingMessage(told) };
    }
    if (!entry) {
      const closer = new AbortController();
      let elsewhere: CloudUseNewer | "tagged" | null = null;
      const created: Open = {
        root,
        openedAt: now(),
        lastNoAt: cloudLinuxLastNoAt(input.current),
        owner: { chatSessionId, key },
        askers: new Map(),
        chats,
        tagged: input.tagged,
        result: Promise.resolve({ answer: "closed", size: null }),
        close: (answer) => {
          elsewhere = answer;
          closer.abort(APPLE_PLAN_REPLACED);
        },
      };
      account.open.set(root, created);
      const run = async (): Promise<Settled> => {
        account.restored.delete(root);
        await chats.closeStale(root);
        const response = await input.post({ root, signal: closer.signal });
        created.close = null;
        if (elsewhere) return { answer: elsewhere, size: null };
        // DAEX is stopping: the card stays open, and its answer is saved after the restart.
        if (response.decision === "none") throw new Error("the chat closed before the card was answered");
        if (!input.sameAccount()) return { answer: "closed", size: null };
        return await conclude(readAnswer(response, input.size), { chat: chatSessionId, key, lastNoAt: created.lastNoAt, priceOf }, input.save);
      };
      created.result = run().then(
        (settled) => {
          settle(created, settled);
          return settled;
        },
        (error: unknown) => {
          account.open.delete(root);
          throw error;
        },
      );
      // Whoever waits on it reports it; with nobody waiting it is only logged.
      created.result.catch((error: unknown) => logger.warn?.("cloud.use_question_failed", { error: getErrorMessage(error) }));
      entry = created;
      lookLater(input.read);
    }
    const starts = entry.askers.get(chatSessionId) ?? new Map<string, Start>();
    entry.askers.set(chatSessionId, starts);
    const start = starts.get(key) ?? { waiting: 0, turn };
    starts.set(key, start);
    start.turn = turn;
    start.waiting += 1;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled: Settled | null;
    try {
      settled = await Promise.race([
        entry.result,
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), told ? ASK_WAIT_MS : ASK_WAIT_UNTOLD_MS); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      start.waiting -= 1;
    }
    // The turn that asked is over: `settle` told the agent, so this command starts nothing by itself.
    if (!settled || (await chats.turnOf(chatSessionId)) !== turn) return { state: "waiting", message: waitingMessage(told) };
    if (settled.answer === "no") return { state: "no", message: CLOUD_USE_NO_MESSAGE };
    if (settled.answer === "closed") return { state: "closed", message: CLOSED_MESSAGE };
    if (settled.answer === "changed") return { state: "closed", message: CHANGED_MESSAGE };
    if (settled.answer === "tagged") return { state: "closed", message: TAGGED_MESSAGE };
    if (settled.answer === "once" && isOwner(entry, chatSessionId, key)) {
      const same = await input.samePrice(settled.size);
      if (same == null) return { state: "unchecked", message: CLOUD_USE_UNCHECKED_MESSAGE };
      if (!same) return { state: "closed", message: PRICE_CHANGED_MESSAGE };
    }
    // Right before the start: only what the account itself says now lets it go.
    const current = await input.read().catch((error: unknown) => {
      logger.warn?.("cloud.use_answer_check_failed", { error: getErrorMessage(error) });
      return null;
    });
    if (!current || current.fallback === true) return { state: "unchecked", message: CLOUD_USE_UNCHECKED_MESSAGE };
    noteAccount(current);
    const answer = cloudAgentUseAnswerOf(current);
    const own = claim(chatSessionId, key, cloudLinuxLastNoAt(current), priceOf);
    if (answer === "yes") return { state: "go", size: isOwner(entry, chatSessionId, key) ? settled.size : null };
    if (own?.once) return { state: "go", size: own.size };
    if (answer === "no") return { state: "no", message: CLOUD_USE_NO_MESSAGE };
    // The yes is gone from the account again.
    if (settled.answer === "yes") return { state: "closed", message: CHANGED_MESSAGE };
    // The card showed one start and its price: every other one asks for itself.
    return await ask({ ...input, current });
  };

  /** A card a restart left open closes like a live one, once the account has a newer answer: looked at now, and again while it is open. */
  const watchRestored = (input: {
    sessionId: string;
    request: PendingInputRequest;
    isOpen: () => boolean;
    chats: CloudUseChats;
    read: () => Promise<CloudAlwaysAllow>;
  }): void => {
    const { sessionId, chats } = input;
    const use = readCloudLaneApprovalCard(input.request)?.agentUse;
    if (!use || (use.account && use.account !== mark)) return;
    account.restored.set(sessionId, {
      openedAt: now(),
      lastNoAt: use.lastNoAt ?? null,
      isOpen: input.isOpen,
      close: (answer) => {
        account.restored.delete(sessionId);
        if (!input.isOpen()) return;
        void chats.closeStale(sessionId).then(
          () => tell(chats, use.askerChatId, { answer, size: null }),
          (error: unknown) => logger.warn?.("cloud.use_question_close_failed", { sessionId, error: getErrorMessage(error) }),
        );
      },
    });
    void input.read().then(noteAccount, () => undefined).then(() => lookLater(input.read));
  };

  /**
   * The brain restarted under an open card: the answer is saved from what the
   * card itself carried. "elsewhere": the account has a newer one, so this
   * click changes nothing. A failed read or save throws and keeps the card open.
   */
  const answerAfterRestart = async (input: {
    sessionId: string;
    request: PendingInputRequest;
    answers: Record<string, string[]> | null;
    byPerson: boolean;
    chats: CloudUseChats;
    read: () => Promise<CloudAlwaysAllow>;
    save: Save;
  }): Promise<void | "elsewhere"> => {
    const use = readCloudLaneApprovalCard(input.request)?.agentUse;
    if (!use) return;
    if (use.account && use.account !== mark) {
      if (!input.answers) return;
      throw new AdeExpectedError(`This question is from another ${BRAND.NAME} account. Sign in to that one to answer it, or close it.`, "user");
    }
    const clicked = readAnswer(
      { decision: input.answers ? "accept" : "cancel", answers: input.answers ?? {}, byPerson: input.byPerson },
      use.size ?? null,
    );
    const lastNoAt = use.lastNoAt ?? null;
    const start = { chat: use.askerChatId, key: use.startKey ?? null, lastNoAt, priceOf: (id: string) => use.sizes.find((size) => size.id === id)?.rate ?? null };
    const save: Save = async (answer, seen) => {
      const saved = await input.save(answer, seen);
      if (saved === "failed") throw new Error(`${BRAND.NAME} couldn't save your answer to your account. Try again.`);
      return saved;
    };
    const watched = account.restored.get(input.sessionId);
    // Its own save must not close it as answered somewhere else.
    account.restored.delete(input.sessionId);
    let settled: Settled;
    try {
      const current = clicked.answer === "once" ? await input.read() : null;
      const newer = current && current.fallback !== true ? cloudUseNewerThan(current, lastNoAt) : null;
      settled = newer ? { answer: newer, size: null } : await conclude(clicked, start, save);
    } catch (error) {
      if (watched) account.restored.set(input.sessionId, watched);
      throw error;
    }
    if (settled.answer === "closed") remember(account.closed, input.sessionId, now() + CLOSED_HOLD_MS);
    await tell(input.chats, use.askerChatId, settled);
    // Another answer than the click: the account had a newer one.
    if (settled.answer !== clicked.answer) return "elsewhere";
  };

  /** The person wrote in a chat: a closed card may come again, and "the cloud" in their words lets an agent ask after a no. It grants nothing. */
  const onPersonMessage = (root: string, text: string): void => {
    account.closed.delete(root);
    if (/\bcloud\b/i.test(text)) remember(account.mentioned, root, now());
  };

  /** The person tagged a cloud computer: a question whose start the tag covers has its answer (`cloudRunnerMentionApproval.ts`). */
  const onTag = (root: string): void => {
    const entry = account.open.get(root);
    if (entry?.tagged()) entry.close?.("tagged");
  };

  /** The person asked for the cloud in this conversation after their no. */
  const askedForCloudSince = (root: string, refusedAt: number): boolean => (account.mentioned.get(root) ?? 0) > refusedAt;

  return { ask, hasOnce, claim, noteAccount, watchRestored, answerAfterRestart, onPersonMessage, onTag, askedForCloudSince };
}

/**
 * The card's answer. Only a person's own click saves a yes or a no; the X, and
 * an older app's Decline, close the card and say nothing for next time.
 */
function readAnswer(response: CloudUseCardResponse, size: string | null): Settled {
  const picked = response.answers[CLOUD_LANE_APPROVAL_QUESTION_ID]?.[0] ?? "";
  const wanted = response.answers[CLOUD_USE_SIZE_QUESTION_ID]?.[0]?.trim() || null;
  const changed = wanted && wanted !== size ? wanted : null;
  if (response.decision !== "accept") return { answer: "closed", size: null };
  if (picked === "yes") return { answer: "once", size: changed };
  if (response.byPerson !== true) return { answer: "closed", size: null };
  if (picked === "always_all") return { answer: "yes", size: changed };
  return { answer: picked === CLOUD_USE_NO_VALUE ? "no" : "closed", size: null };
}
