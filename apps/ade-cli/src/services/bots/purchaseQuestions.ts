/**
 * "A scout asks before it buys anything" (`shared/purchaseGuard.ts`): the
 * brain's half. Every click and key press of a scout runs through `run`, which
 * stamps the guard. When the browser or the screen answers that the press
 * commits money, nothing was pressed: the person gets a card in the scout's
 * chat, and the press runs only after their yes.
 *
 * One yes is one press of one button at one total. A yes that comes when no
 * command waits any more is kept for a short time, and the scout is told to
 * run its command again.
 */
import type { CardRequestChatInput } from "../../../../desktop/src/main/services/chat/chatCardRequest";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { AdeExpectedError } from "../../../../desktop/src/shared/expectedError";
import { readPurchaseStep, type PurchaseGuard, type PurchaseStep } from "../../../../desktop/src/shared/purchaseGuard";

/** Under an agent shell's usual two-minute limit, so the scout reads the answer and not a killed command. */
const WAIT_MS = 100_000;
/** How long the card stays open. */
const CARD_MS = 12 * 60 * 60_000;
/** How long a yes stays good: the page can change under an old one. */
const YES_MS = 15 * 60_000;

type Answer = { kind: "yes" } | { kind: "no"; words: string | null; byAgent?: boolean } | { kind: "unanswered" };
type Card = { answer: Promise<Answer>; waiting: number };

export type PurchaseQuestionsDeps = {
  /** `byPerson`: a person answered, on one of their own devices. */
  requestChatInput: (input: Parameters<CardRequestChatInput>[0]) =>
    Promise<Awaited<ReturnType<CardRequestChatInput>> & { byPerson?: boolean }>;
  wakeChat: (input: { sessionId: string; text: string }) => Promise<unknown>;
  logger: { info(event: string, data?: Record<string, unknown>): void; warn(event: string, data?: Record<string, unknown>): void };
  now?: () => number;
  waitMs?: number;
};

const place = (step: PurchaseStep): string => (step.where ? ` on ${step.where}` : "");

export function createPurchaseQuestions(deps: PurchaseQuestionsDeps) {
  const now = deps.now ?? Date.now;
  const cards = new Map<string, Card>();
  /** Yes answers no press has used yet: chat → purchase key → when. */
  const approvals = new Map<string, Map<string, number>>();

  const takeApprovals = (chat: string): Map<string, number> => {
    const taken = new Map([...approvals.get(chat) ?? []].filter(([, at]) => now() - at < YES_MS));
    approvals.delete(chat);
    return taken;
  };
  const keepApprovals = (chat: string, kept: ReadonlyMap<string, number>): void => {
    if (!kept.size) return;
    const mine = approvals.get(chat) ?? new Map<string, number>();
    for (const [key, at] of kept) mine.set(key, at);
    approvals.set(chat, mine);
  };

  const ask = (chat: string, step: PurchaseStep): Card => {
    const id = `${chat}\n${step.key}`;
    const open = cards.get(id);
    if (open) return open;
    const card: Card = {
      waiting: 0,
      answer: (async (): Promise<Answer> => {
        const question = `Press “${step.label}”${place(step)}?${step.total ? ` The total is ${step.total}.` : ""}`;
        const response = await deps.requestChatInput({
          chatSessionId: chat,
          title: `Buy this${place(step)}?`,
          body: question,
          timeoutMs: CARD_MS,
          allowsFreeform: true,
          eventDescription: `Buy this${place(step)}?`,
          questions: [{
            id: "buy",
            header: step.total ?? "Purchase",
            question,
            allowsFreeform: true,
            options: [
              { label: "Yes, buy it", value: "yes" },
              { label: "No", value: "no" },
            ],
          }],
        });
        if (response.timedOut) return { kind: "unanswered" };
        const answer = response.answers.buy?.[0] ?? "";
        if (response.decision !== "decline" && response.decision !== "cancel" && answer === "yes") {
          // A card an agent answered is no yes from the person.
          return response.byPerson === true ? { kind: "yes" } : { kind: "no", words: null, byAgent: true };
        }
        const said = (answer && answer !== "no" && answer !== "yes" ? answer : response.responseText ?? "").trim();
        return { kind: "no", words: said || null };
      })().then((answer) => {
        cards.delete(id);
        deps.logger.info("bots.purchase_answered", { answer: answer.kind, waited: card.waiting > 0 });
        if (answer.kind === "yes") keepApprovals(chat, new Map([[step.key, now()]]));
        if (!card.waiting && answer.kind !== "unanswered") {
          void deps.wakeChat({ sessionId: chat, text: wakeText(step, answer) })
            .catch((error: unknown) => deps.logger.warn("bots.purchase_wake_failed", { error: error instanceof Error ? error.message : String(error) }));
        }
        return answer;
      }, (error: unknown) => {
        cards.delete(id);
        throw error;
      }),
    };
    // The waiters report a failed card; one nobody waits for is only logged.
    card.answer.catch((error: unknown) => deps.logger.warn("bots.purchase_card_failed", { error: error instanceof Error ? error.message : String(error) }));
    cards.set(id, card);
    return card;
  };

  const wait = async (card: Card, signal: AbortSignal | null): Promise<Answer | "waiting"> => {
    card.waiting += 1;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      return await Promise.race([
        card.answer,
        new Promise<"waiting">((resolve) => {
          onAbort = () => resolve("waiting");
          timer = setTimeout(onAbort, deps.waitMs ?? WAIT_MS);
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      card.waiting -= 1;
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  };

  return {
    /** Runs one press of a scout. `press` sends it with the guard it is given. */
    async run(input: { chatSessionId: string; signal?: AbortSignal | null; press: (guard: PurchaseGuard) => Promise<unknown> }): Promise<unknown> {
      const { chatSessionId: chat, press } = input;
      const signal = input.signal ?? null;
      // Taken before the press: two commands can never spend one yes. A press
      // that fails keeps none of them, so a retry asks again.
      const held = takeApprovals(chat);
      const first = await press({ approved: [...held.keys()] });
      const step = readPurchaseStep(first);
      if (step) held.delete(step.approved ? step.key : "");
      keepApprovals(chat, held);
      if (!step || step.approved) return first;

      const answer = await wait(ask(chat, step), signal);
      if (answer === "waiting" || answer.kind === "unanswered") {
        throw new AdeExpectedError(
          `${BRAND.NAME} asked the person: press “${step.label}”${place(step)}?${step.total ? ` Total ${step.total}.` : ""} They have not answered yet, and nothing was pressed. Run the same command again to wait more, or end your turn: ${BRAND.NAME} tells you when they answer. Do not buy it another way.`,
          "user",
        );
      }
      if (answer.kind === "no") throw new AdeExpectedError(noText(step, answer), "user");
      // The command that asked is gone: the yes stays for the next one.
      if (signal?.aborted) throw new AdeExpectedError("The command stopped before the person answered. Run it again.", "user");
      const yes = takeApprovals(chat);
      const mine = yes.has(step.key);
      yes.delete(step.key);
      keepApprovals(chat, yes);
      if (!mine) throw new AdeExpectedError(`Another command already pressed “${step.label}”. Look at the page before you press it again.`, "user");
      const second = await press({ approved: [step.key] });
      const changed = readPurchaseStep(second);
      if (changed && !changed.approved) {
        throw new AdeExpectedError(
          `The page changed after the person said yes: it now shows “${changed.label}”${changed.total ? `, total ${changed.total}` : ""}. Nothing was pressed. Look at the page, then run the command again to ask the person about it.`,
          "user",
        );
      }
      return second;
    },
  };
}

function noText(step: PurchaseStep, { words, byAgent }: Extract<Answer, { kind: "no" }>): string {
  if (byAgent) return `An agent answered the card for “${step.label}”${place(step)}. Only the person can say yes, in the ${BRAND.NAME} app. Nothing was pressed.`;
  return `The person said no to “${step.label}”${place(step)}. Nothing was pressed.${words ? ` They wrote: “${words}”.` : ""} Do not buy it another way.`;
}

function wakeText(step: PurchaseStep, answer: Exclude<Answer, { kind: "unanswered" }>): string {
  return answer.kind === "yes"
    ? `The person said yes: press “${step.label}”${place(step)}${step.total ? ` (total ${step.total})` : ""}. Nothing was pressed yet. Look at the page, then run the same command again; ${BRAND.NAME} does not ask a second time if the total is the same.`
    : noText(step, answer);
}

export type PurchaseQuestions = ReturnType<typeof createPurchaseQuestions>;

const PURCHASE_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  built_in_browser: new Set(["click", "dispatchKey"]),
  mac_desktop: new Set(["click", "press", "type"]),
};

/** An action that can press a buy button. */
export function canPressPurchase(domain: string, action: string): boolean {
  return Object.hasOwn(PURCHASE_ACTIONS, domain) && PURCHASE_ACTIONS[domain]!.has(action);
}
