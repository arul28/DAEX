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
 * Process-level state: every project's `cloud` actions in one brain share it.
 */
import { createHash } from "node:crypto";
import { APPLE_PLAN_REPLACED } from "../../../shared/applePlan";
import { cloudAgentUseAnswerOf, normalizeCloudLinuxRefusedAt, type CloudAlwaysAllow } from "../../../shared/adeCloud";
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
/** How long "Only this time" waits for the agent to run its command again. */
const PASS_MS = 60 * 60_000;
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
  | { state: "waiting" | "no" | "closed"; message: string };

type Answer = "yes" | "once" | "no" | "closed";
type Settled = { answer: Answer; size: string | null };
type Start = { waiting: number; turn: string | null };
type Open = {
  root: string;
  openedAt: number;
  /** The account's "no" when it opened: only a newer one answers it. */
  refusedAt: number | null;
  /** The start on the card: its size and "Only this time" are for this one alone. */
  owner: { chatSessionId: string; key: string };
  /** "Only this time" is used up. */
  onceUsed: boolean;
  askers: Map<string, Map<string, Start>>;
  chats: CloudUseChats;
  logger: CloudLogger;
  result: Promise<Settled>;
  /** Closes the card: the account's answer came from somewhere else. */
  close: ((answer: "yes" | "no") => void) | null;
};
/** A card a restart left open with nobody behind it, by its chat. */
type Restored = { openedAt: number; refusedAt: number | null; isOpen: () => boolean; close: (answer: "yes" | "no") => void };
type Account = {
  open: Map<string, Open>;
  restored: Map<string, Restored>;
  passes: Map<string, Array<{ key: string; size: string | null; at: number; until: number }>>;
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
    account = { open: new Map(), restored: new Map(), passes: new Map(), closed: new Map(), mentioned: new Map(), look: null };
    accounts.set(scope, account);
  }
  return account;
}

/** The account's yes or no when it is newer than a card opened with `refusedAt`; null while the card's question still stands. */
function answerNewerThan(value: CloudAlwaysAllow, refusedAt: number | null): "yes" | "no" | null {
  const answer = cloudAgentUseAnswerOf(value);
  if (answer === "yes") return "yes";
  return answer === "no" && normalizeCloudLinuxRefusedAt(value.linuxRefusedAt) !== refusedAt ? "no" : null;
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
const yesMessage = (once: boolean): string =>
  `The person said yes to ${BRAND.CLOUD_NAME}${once ? ", for this one time" : ": agents can use it when they need it"}. Your earlier start did not run. Run its command again if it still helps.`;

/** Which account a card is for, without its id: chats are read by more than their owner. */
export const cloudUseAccountMark = (scope: string): string => createHash("sha256").update(scope).digest("hex").slice(0, 16);

/** The question for one account. `scope`: the account's id. */
export function cloudUseQuestionOf(scope: string, now: () => number = Date.now) {
  const account = accountOf(scope);

  const addPass = (chatSessionId: string, key: string, size: string | null): void => {
    const kept = (account.passes.get(chatSessionId) ?? []).filter((pass) => pass.until > now() && pass.key !== key);
    remember(account.passes, chatSessionId, [...kept, { key, size, at: now(), until: now() + PASS_MS }]);
  };

  /** Uses up the late answer for this very start (same task, same size), with the size the person picked for it. One from before `since` (their "no") counts no more. */
  const takePass = (chatSessionId: string, key: string, since = 0): { size: string | null } | null => {
    const left = (account.passes.get(chatSessionId) ?? []).filter((pass) => pass.until > now() && pass.at > since);
    const pass = left.find((entry) => entry.key === key) ?? null;
    if (pass) left.splice(left.indexOf(pass), 1);
    if (left.length) account.passes.set(chatSessionId, left);
    else account.passes.delete(chatSessionId);
    return pass ? { size: pass.size } : null;
  };

  /** The person answered this very start after `since` (their "no"), and it hasn't run yet. */
  const answeredSince = (chatSessionId: string, key: string, since: number): boolean =>
    (account.passes.get(chatSessionId) ?? []).some((pass) => pass.key === key && pass.at > since && pass.until > now());

  const tell = async (chats: CloudUseChats, chatSessionId: string, answer: Answer, logger: CloudLogger, covered = true): Promise<void> => {
    try {
      if (!(await chats.canTell(chatSessionId))) return;
      if (answer === "closed") await chats.note(chatSessionId, CLOSED_MESSAGE);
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
        if (own && (settled.answer === "once" || (settled.answer === "yes" && settled.size))) addPass(chatSessionId, entry.owner.key, settled.size);
        if (unread.length) await tell(entry.chats, chatSessionId, settled.answer, entry.logger, settled.answer !== "once" || own);
      })();
    }
  };

  /** The account's answer, as just read or saved: it closes every open question it answers. */
  const noteAccount = (value: CloudAlwaysAllow | null | undefined): void => {
    if (!value || value.fallback === true) return;
    for (const entry of [...account.open.values(), ...account.restored.values()]) {
      const answer = answerNewerThan(value, entry.refusedAt);
      if (answer) entry.close?.(answer);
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
   * account and answers false when it couldn't: the start then goes ahead
   * once, and a no still counts for this one.
   */
  const ask = async (input: {
    chatSessionId: string;
    /** The same start keeps its key when the agent runs its command again. */
    key: string;
    chats: CloudUseChats;
    current: CloudAlwaysAllow | null;
    read: () => Promise<CloudAlwaysAllow>;
    save: (answer: "yes" | "no") => Promise<boolean>;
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
      let elsewhere: "yes" | "no" | null = null;
      const created: Open = {
        root,
        openedAt: now(),
        refusedAt: normalizeCloudLinuxRefusedAt(input.current?.linuxRefusedAt),
        owner: { chatSessionId, key },
        onceUsed: false,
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
        const settled = readAnswer(response, input.size);
        if (settled.answer === "yes" || settled.answer === "no") {
          const saved = await input.save(settled.answer);
          if (!saved && settled.answer === "yes") return { answer: "once", size: settled.size };
        }
        return settled;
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
    const mine = isOwner(entry, chatSessionId, key);
    if (settled.answer === "once") {
      // The card showed one start and its price: every other one asks for itself.
      if (!mine || entry.onceUsed) return await ask(input);
      entry.onceUsed = true;
    }
    return { state: "go", size: mine ? settled.size : null };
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
    if (!use || (use.account && use.account !== cloudUseAccountMark(scope))) return;
    account.restored.set(sessionId, {
      openedAt: now(),
      refusedAt: use.refusedAt ?? null,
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
    save: (answer: "yes" | "no") => Promise<boolean>;
    logger: CloudLogger;
  }): Promise<void | "elsewhere"> => {
    const use = readCloudLaneApprovalCard(input.request)?.agentUse;
    if (!use) return;
    if (use.account && use.account !== cloudUseAccountMark(scope)) {
      if (!input.answers) return;
      throw new AdeExpectedError(`This question is from another ${BRAND.NAME} account. Sign in to that one to answer it, or close it.`, "user");
    }
    const settled = readAnswer(
      { decision: input.answers ? "accept" : "cancel", answers: input.answers ?? {}, byPerson: input.byPerson },
      use.size ?? null,
    );
    const watched = account.restored.get(input.sessionId);
    // Its own save must not close it as answered somewhere else.
    account.restored.delete(input.sessionId);
    try {
      if (settled.answer !== "closed") {
        const elsewhere = answerNewerThan(await input.read(), use.refusedAt ?? null);
        if (elsewhere) {
          await tell(input.chats, use.askerChatId, elsewhere, input.logger);
          return "elsewhere";
        }
      }
      if ((settled.answer === "yes" || settled.answer === "no") && !(await input.save(settled.answer))) {
        throw new Error(`${BRAND.NAME} couldn't save your answer to your account. Try again.`);
      }
    } catch (error) {
      if (watched) account.restored.set(input.sessionId, watched);
      throw error;
    }
    if (settled.answer === "closed") remember(account.closed, input.sessionId, now() + CLOSED_HOLD_MS);
    if (settled.answer === "once" || (settled.answer === "yes" && settled.size)) {
      // A card with no start key names no start: that one asks again.
      if (use.startKey) addPass(use.askerChatId, use.startKey, settled.size);
    }
    await tell(input.chats, use.askerChatId, settled.answer, input.logger);
  };

  /** The person wrote in a chat: a closed card may come again, and "the cloud" in their words lets an agent ask after a no. It grants nothing. */
  const onPersonMessage = (root: string, text: string): void => {
    account.closed.delete(root);
    if (/\bcloud\b/i.test(text)) remember(account.mentioned, root, now());
  };

  /** The person asked for the cloud in this conversation after their no. */
  const askedForCloudSince = (root: string, refusedAt: number): boolean => (account.mentioned.get(root) ?? 0) > refusedAt;

  return { ask, takePass, answeredSince, noteAccount, watchRestored, answerAfterRestart, onPersonMessage, askedForCloudSince };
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
