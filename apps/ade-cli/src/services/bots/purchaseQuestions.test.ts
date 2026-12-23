import { describe, expect, it, vi } from "vitest";
import type { PurchaseGuard, PurchaseStep } from "../../../../desktop/src/shared/purchaseGuard";
import { createPurchaseQuestions, type PurchaseQuestionsDeps } from "./purchaseQuestions";

type CardAnswer = Awaited<ReturnType<PurchaseQuestionsDeps["requestChatInput"]>>;

const answered = (value: string, byPerson = true): CardAnswer =>
  ({ decision: "accept", answers: { buy: [value] }, responseText: null, byPerson }) as CardAnswer;

/**
 * A page with one buy button. As the real browser does, it presses only when
 * the guard has a yes for this button at the total it shows now.
 */
function shop() {
  const page = { total: "$20.00", bought: [] as string[] };
  const press = async (guard: PurchaseGuard) => {
    const key = `shop.test|place order|${page.total}`;
    const approved = guard.approved.includes(key);
    if (approved) page.bought.push(page.total);
    const purchase: PurchaseStep = { key, label: "Place order", where: "shop.test", total: page.total, approved };
    return { ok: true, purchase };
  };
  return { page, press };
}

function harness(waitMs?: number) {
  const replies: Array<(answer: CardAnswer) => void> = [];
  const requestChatInput = vi.fn(() => new Promise<CardAnswer>((resolve) => replies.push(resolve)));
  const wakeChat = vi.fn(async (_input: { sessionId: string; text: string }) => undefined);
  const time = { now: 0 };
  const questions = createPurchaseQuestions({
    requestChatInput: requestChatInput as never,
    wakeChat,
    logger: { info: () => {}, warn: () => {} },
    now: () => time.now,
    ...(waitMs === undefined ? {} : { waitMs }),
  });
  const reply = async (answer: CardAnswer) => {
    await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0));
    replies.shift()!(answer);
  };
  return { questions, requestChatInput, wakeChat, reply, time };
}

describe("a scout asks before it buys", () => {
  it("presses once for one yes, and asks again for the next press", async () => {
    const h = harness();
    const { page, press } = shop();
    const first = h.questions.run({ chatSessionId: "scout", press });
    await h.reply(answered("yes"));
    await first;
    expect(page.bought).toEqual(["$20.00"]);

    const second = h.questions.run({ chatSessionId: "scout", press });
    await h.reply(answered("no"));
    await expect(second).rejects.toThrow(/said no/);
    expect(h.requestChatInput).toHaveBeenCalledTimes(2);
    expect(page.bought).toEqual(["$20.00"]);
  });

  it("takes a yes only from a person, and only for the total they saw", async () => {
    const h = harness();
    const { page, press } = shop();
    const byAgent = h.questions.run({ chatSessionId: "scout", press });
    await h.reply(answered("yes", false));
    await expect(byAgent).rejects.toThrow(/Only the person can say yes/);

    const priceChanged = h.questions.run({ chatSessionId: "scout", press });
    await vi.waitFor(() => expect(h.requestChatInput).toHaveBeenCalledTimes(2));
    page.total = "$2,000.00";
    await h.reply(answered("yes"));
    await expect(priceChanged).rejects.toThrow(/page changed/);
    expect(page.bought).toEqual([]);

    // A card DAEX closed (Stop, a runtime that ended) is no "no" from the person.
    const closed = h.questions.run({ chatSessionId: "scout", press });
    await h.reply({ decision: "cancel", answers: {}, responseText: null } as CardAnswer);
    await expect(closed).rejects.toThrow(/closed without an answer/);
  });

  it("never presses for a command that stopped, and keeps the yes a short time for the next one", async () => {
    const h = harness();
    const { page, press } = shop();
    const killed = new AbortController();
    const stopped = h.questions.run({ chatSessionId: "scout", signal: killed.signal, press });
    await vi.waitFor(() => expect(h.requestChatInput).toHaveBeenCalledTimes(1));
    killed.abort();
    await expect(stopped).rejects.toThrow(/not answered yet/);
    await h.reply(answered("yes"));
    await vi.waitFor(() => expect(h.wakeChat).toHaveBeenCalledWith({ sessionId: "scout", text: expect.stringMatching(/said yes/) }));
    expect(page.bought).toEqual([]);

    // Another scout's press does not use it, and an old yes is no yes.
    void h.questions.run({ chatSessionId: "other", press }).catch(() => {});
    await vi.waitFor(() => expect(h.requestChatInput).toHaveBeenCalledTimes(2));
    expect(page.bought).toEqual([]);
    h.time.now = 60 * 60_000;
    void h.questions.run({ chatSessionId: "scout", press }).catch(() => {});
    await vi.waitFor(() => expect(h.requestChatInput).toHaveBeenCalledTimes(3));
    expect(page.bought).toEqual([]);
  });
});
