import { describe, expect, it, vi } from "vitest";
import { createClientSendLedger } from "./chatClientSendLedger";

/**
 * A person's send that goes out as a steer answers "queued" before the agent
 * has it. The ledger must forget a steer that failed, whenever that comes to
 * light, and must never forget a retry the brain took since.
 */

const chat = "chat-1";
const asSteer = { namesSteer: true };

function setup(options: { maxEntries?: number } = {}) {
  let clock = 1_000_000;
  const ledger = createClientSendLedger({ ttlMs: 60_000, now: () => clock, ...options });
  /** One attempt of `id`; `during` runs inside the send. Resolves whether the brain ran it rather than answering from memory. */
  const attempt = async (id: string, during: () => void | Promise<void> = () => {}): Promise<boolean> => {
    const send = vi.fn(async () => { await during(); return "queued"; });
    await ledger.run(chat, id, send, () => "queued", asSteer);
    return send.mock.calls.length > 0;
  };
  const steer = (steerId: string) => () => ledger.noteSteer(chat, steerId);
  return { ledger, attempt, steer, advance: (ms: number) => { clock += ms; } };
}

describe("a queued send whose steer fails", () => {
  it("runs again, whether the steer failed after the send answered or while it still ran", async () => {
    const { ledger, attempt, steer } = setup();
    await attempt("late", steer("steer-late"));
    expect(await attempt("late")).toBe(false);
    ledger.noteSteerFailed(chat, "steer-late");
    expect(await attempt("late")).toBe(true);

    await attempt("early", () => { ledger.noteSteer(chat, "steer-early"); ledger.noteSteerFailed(chat, "steer-early"); });
    expect(await attempt("early")).toBe(true);
  });

  it("stays taken once the agent got it", async () => {
    const { ledger, attempt, steer } = setup();
    await attempt("got", steer("steer-got"));
    ledger.noteSteerDelivered(chat, "steer-got");
    ledger.noteSteerFailed(chat, "steer-got");
    expect(await attempt("got")).toBe(false);
  });

  it("never forgets a newer send of the same id", async () => {
    const { ledger, attempt, steer, advance } = setup();
    await attempt("again", steer("steer-old"));
    advance(60_001);
    // The first receipt ran out, and the retry was taken as a steer of its own.
    expect(await attempt("again", steer("steer-new"))).toBe(true);
    ledger.noteSteerFailed(chat, "steer-old");
    expect(await attempt("again")).toBe(false);
    ledger.noteSteerFailed(chat, "steer-new");
    expect(await attempt("again")).toBe(true);
  });

  it("is found behind any number of later steers while its send is still answered for", async () => {
    const { ledger, attempt, steer } = setup();
    await attempt("first", steer("steer-first"));
    for (let index = 0; index < 400; index += 1) await attempt(`send-${index}`, steer(`steer-${index}`));
    expect(await attempt("first")).toBe(false);
    ledger.noteSteerFailed(chat, "steer-first");
    expect(await attempt("first")).toBe(true);
  });
});
