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
 * An answer is a record (`CloudUseAnswer`), bound to what the person saw: the
 * account, the account's last "no" when the card opened, the exact start and
 * its price, and an end time. Each step that uses it (a save, its retry, a
 * start, a start after a late answer) compares it with the account again right
 * before it acts. When a part differs, nothing is saved or started: the card
 * closes as answered somewhere else, or DAEX asks again. A no needs no such
 * check: it is always saved.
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
  /** The asking chat and its exact start (`cloudUseKeyOf`: task, repository, size, price, sizing policy). */
  chat: string;
  key: string;
  /** The size the person picked on the card; null: as asked. */
  size: string | null;
  /** "Only this time": it lets this one start. Else the account's yes does, and only the size is from here. */
  once: boolean;
  /** The account's last "no" when the card opened. Another one since ends the answer. */
  lastNoAt: number | null;
  until: number;
};
/** Where the answers outlive a restart: this computer's encrypted store. */
export type CloudUseAnswerStore = { getSync(key: string): string | null; setSync(key: string, value: string): void };

/** The account's answer is newer than a card: yes, no, or no answer again after a no ("changed"). */
export type CloudUseNewer = "yes" | "no" | "changed";
export type CloudUseSaved = "saved" | "failed" | { newer: CloudUseNewer };
type Save = (answer: "yes" | "no", lastNoAt: number | null) => Promise<CloudUseSaved>;

type Answer = "yes" | "once" | "no" | "closed" | "changed";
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
  logger: CloudLogger;
  result: Promise<Settled>;
  /** Closes the card: the account's answer came from somewhere else. */
  close: ((answer: CloudUseNewer) => void) | null;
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

/** Answers this computer's store refused: they end with this process, and DAEX asks again. */
let unkept: CloudUseAnswer[] = [];

function keptAnswers(store: CloudUseAnswerStore | null, now: number): CloudUseAnswer[] {
  const raw = store?.getSync(ANSWERS_KEY);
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
export const CLOUD_USE_UNCHECKED_MESSAGE =
  `${BRAND.NAME} couldn't check the person's answer on their account just now, so nothing started. Run the command again in a moment.`;
const yesMessage = (once: boolean): string =>
  `The person said yes to ${BRAND.CLOUD_NAME}${once ? ", for this one time" : ": agents can use it when they need it"}. Your earlier start did not run. Run its command again if it still helps.`;

/** Which account a card is for, without its id: chats are read by more than their owner. */
export const cloudUseAccountMark = (scope: string): string => createHash("sha256").update(scope).digest("hex").slice(0, 16);

/** The question for one account. `scope`: the account's id. `store`: where answers outlive a restart. */
export function cloudUseQuestionOf(scope: string, store: CloudUseAnswerStore | null, now: () => number = Date.now) {
  const account = accountOf(scope);
  const mark = cloudUseAccountMark(scope);
  const isFor = (entry: CloudUseAnswer, chat: string, key: string): boolean => entry.account === mark && entry.chat === chat && entry.key === key;

  /** Keeps the answer for this start in place of an older one. False when only this process knows it. */
  const keep = (answer: Pick<CloudUseAnswer, "chat" | "key" | "size" | "once" | "lastNoAt">, logger: CloudLogger): boolean => {
    const entry: CloudUseAnswer = { ...answer, account: mark, until: now() + ANSWER_MS };
    unkept = unkept.filter((other) => !isFor(other, entry.chat, entry.key));
    try {
      if (store) {
        store.setSync(ANSWERS_KEY, JSON.stringify([...keptAnswers(store, now()).filter((other) => !isFor(other, entry.chat, entry.key)), entry].slice(-ANSWERS_MAX)));
        return true;
      }
    } catch (error) {
      logger.warn?.("cloud.use_answer_keep_failed", { error: getErrorMessage(error) });
    }
    unkept = [...unkept, entry].slice(-ANSWERS_MAX);
    return false;
  };

  /** The answer for this very start, while the account's last "no" is still the one the person saw. */
  const answerFor = (chat: string, key: string, lastNoAt: number | null): CloudUseAnswer | null =>
    [...unkept, ...keptAnswers(store, now())].find((entry) => isFor(entry, chat, key) && entry.until > now() && entry.lastNoAt === lastNoAt) ?? null;

  /** Uses the answer up. Throws when it can't be crossed out: it must not start two computers. */
  const take = (chat: string, key: string, lastNoAt: number | null): CloudUseAnswer | null => {
    const found = answerFor(chat, key, lastNoAt);
    if (found) drop(chat, key);
    return found;
  };
  const drop = (chat: string, key: string): void => {
    unkept = unkept.filter((entry) => !isFor(entry, chat, key));
    const kept = keptAnswers(store, now());
    if (kept.some((entry) => isFor(entry, chat, key))) store!.setSync(ANSWERS_KEY, JSON.stringify(kept.filter((entry) => !isFor(entry, chat, key))));
  };

  /**
   * Turns the person's click into the account's answer. Its record is kept
   * first, so no save can outlive the size the person picked: when it can't
   * be kept, the yes counts for this one start alone.
   */
  const conclude = async (
    settled: Settled,
    start: Pick<CloudUseAnswer, "chat" | "lastNoAt"> & { key: string | null },
    save: Save,
    logger: CloudLogger,
  ): Promise<{ settled: Settled; saved: CloudUseSaved | null }> => {
    const { chat, key, lastNoAt } = start;
    const { answer, size } = settled;
    if (answer === "no") return { settled, saved: await save("no", lastNoAt) };
    if (answer !== "yes" && answer !== "once") return { settled, saved: null };
    if (key) drop(chat, key);
    // A card with no start key names no start: that one asks again.
    const kept = !key || (answer === "yes" && !size) || keep({ chat, key, size, once: answer === "once", lastNoAt }, logger);
    if (answer === "once") return { settled, saved: null };
    const saved = kept ? await save("yes", lastNoAt) : "failed";
    if (saved === "saved") return { settled, saved };
    if (saved === "failed") {
      if (key) keep({ chat, key, size, once: true, lastNoAt }, logger);
      return { settled: { answer: "once", size }, saved };
    }
    if (key) drop(chat, key);
    return { settled: { answer: saved.newer, size: null }, saved };
  };

  const tell = async (chats: CloudUseChats, chatSessionId: string, answer: Answer, logger: CloudLogger, covered = true): Promise<void> => {
    try {
      if (!(await chats.canTell(chatSessionId))) return;
      if (answer === "closed") await chats.note(chatSessionId, CLOSED_MESSAGE);
      else if (answer === "changed") await chats.tell(chatSessionId, CHANGED_MESSAGE);
      else await chats.tell(chatSessionId, answer === "no" ? CLOUD_USE_NO_MESSAGE : covered ? yesMessage(answer === "once") : NOT_THIS_ONE_MESSAGE);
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
        if (unread.length) await tell(entry.chats, chatSessionId, settled.answer, entry.logger, settled.answer !== "once" || own);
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
    /** False once another account is signed in: an answer to this one's card then counts for nobody. */
    sameAccount: () => boolean;
    logger: CloudLogger;
  }): Promise<CloudUseOutcome> => {
    const { chatSessionId, key, chats, logger } = input;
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
      let elsewhere: CloudUseNewer | null = null;
      const created: Open = {
        root,
        openedAt: now(),
        lastNoAt: cloudLinuxLastNoAt(input.current),
        owner: { chatSessionId, key },
        askers: new Map(),
        chats,
        logger,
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
        return (await conclude(readAnswer(response, input.size), { chat: chatSessionId, key, lastNoAt: created.lastNoAt }, input.save, logger)).settled;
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
    // Right before the start: only what the account itself says now lets it go.
    const current = await input.read().catch((error: unknown) => {
      logger.warn?.("cloud.use_answer_check_failed", { error: getErrorMessage(error) });
      return null;
    });
    if (!current || current.fallback === true) return { state: "unchecked", message: CLOUD_USE_UNCHECKED_MESSAGE };
    noteAccount(current);
    const answer = cloudAgentUseAnswerOf(current);
    const own = take(chatSessionId, key, cloudLinuxLastNoAt(current));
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
    logger: CloudLogger;
  }): void => {
    const { sessionId, chats, logger } = input;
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
          () => tell(chats, use.askerChatId, answer, logger),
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
    logger: CloudLogger;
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
    const start = { chat: use.askerChatId, key: use.startKey ?? null, lastNoAt: use.lastNoAt ?? null };
    const watched = account.restored.get(input.sessionId);
    // Its own save must not close it as answered somewhere else.
    account.restored.delete(input.sessionId);
    let settled: Settled;
    try {
      const current = clicked.answer === "once" ? await input.read() : null;
      const newer = current && current.fallback !== true ? cloudUseNewerThan(current, start.lastNoAt) : null;
      const done = newer ? null : await conclude(clicked, start, input.save, input.logger);
      if (done?.saved === "failed") {
        if (start.key) drop(start.chat, start.key);
        throw new Error(`${BRAND.NAME} couldn't save your answer to your account. Try again.`);
      }
      const elsewhere = newer ?? (typeof done?.saved === "object" ? done.saved?.newer : null);
      if (!done || elsewhere) {
        await tell(input.chats, use.askerChatId, elsewhere ?? "changed", input.logger);
        return "elsewhere";
      }
      settled = done.settled;
    } catch (error) {
      if (watched) account.restored.set(input.sessionId, watched);
      throw error;
    }
    if (settled.answer === "closed") remember(account.closed, input.sessionId, now() + CLOSED_HOLD_MS);
    await tell(input.chats, use.askerChatId, settled.answer, input.logger);
  };

  /** The person wrote in a chat: a closed card may come again, and "the cloud" in their words lets an agent ask after a no. It grants nothing. */
  const onPersonMessage = (root: string, text: string): void => {
    account.closed.delete(root);
    if (/\bcloud\b/i.test(text)) remember(account.mentioned, root, now());
  };

  /** The person asked for the cloud in this conversation after their no. */
  const askedForCloudSince = (root: string, refusedAt: number): boolean => (account.mentioned.get(root) ?? 0) > refusedAt;

  return { ask, answerFor, take, noteAccount, watchRestored, answerAfterRestart, onPersonMessage, askedForCloudSince };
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
