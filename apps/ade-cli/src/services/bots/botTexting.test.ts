import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBotTexting, type BotTextingDeps } from "./botTexting";
import { buildMirroredChildPendingRequest, claudeCloudSignInRequest, cliChildWaitRequest } from "../../../../desktop/src/main/services/chat/scoutMirroredChildCards";
import { CloudApiError } from "../../../../desktop/src/shared/cloudApiClient";
import type { CloudScoutTextEvent, CloudScoutTexts, CloudScoutTextSend } from "../../../../account-directory/src/cloud/contract";
import { CTO_INTERIM_REPLY_ID_PREFIX, type AgentChatEvent, type PendingInputRequest } from "../../../../desktop/src/shared/types/chat";
import { isUserOnlyConsentCard } from "../../../../desktop/src/shared/types/macDesktop";
import type { BotId } from "../../../../desktop/src/shared/types/bots";

const SCOUT = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa" as BotId;
const OTHER = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb" as BotId;
const CHAT = "chat-scout";
const HOOK = "hook-1";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** The relay (held until acknowledged), the account server's sends and the scout's chat, around the real service. */
/** When the nth setup was made. */
const madeAt = (nth: number): string => new Date(Date.UTC(2026, 0, 1, 0, nth)).toISOString();

function setup(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-texting-"))) {
  const held = new Map<string, CloudScoutTextEvent>();
  const sent: CloudScoutTextSend[] = [];
  const open: PendingInputRequest[] = [];
  const chat = {
    sendMessage: vi.fn(async (_args: Record<string, unknown>) => ({})),
    listPendingInputs: () => ({ requests: open }),
    isPendingInputLeftByRestart: vi.fn((_args: { sessionId: string; itemId: string }) => false),
    respondToInput: vi.fn(async (_args: Record<string, unknown>) => ({})),
    requestChatInput: vi.fn(async (_args: Record<string, any>): Promise<unknown> => ({ decision: "cancel" })),
    respondToDaexCard: vi.fn(async (_args: Record<string, unknown>) => {}),
    isCtoThreadBusy: vi.fn(async () => false),
  };
  const account: { texts: CloudScoutTexts } = { texts: { state: "off" } };
  /** Questions with choices that never get an answer from the server, while `hangs`, failing sends while `failSend`, or no chat while `failHost`. `receivedAt`: when the relay got the texts. `opened`: how often a chat was asked for; `opening`, `account` and `sending`: what a chat, the account or a send waits for. `failPull`: the account's scouts can't be read; `stalePull`: they are read as they were before the newest setup. `at`: when texting was set up, as the server knows it; "" for one that doesn't. `moving`, `arriving`: DAEX Cloud moves this computer, or brought the scout's files here. */
  const line = { hangs: false, hung: 0, failSend: false, failHost: false, opened: 0, opening: null as Promise<void> | null, account: null as Promise<void> | null, sending: null as Promise<void> | null, failPull: false, stalePull: false, receivedAt: "", at: madeAt(1), moving: false, arriving: false };
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    if (String(input).includes("/hooks/ack")) {
      for (const id of (JSON.parse(String(init!.body)) as { eventIds: string[] }).eventIds) held.delete(id);
      return Response.json({ ok: true });
    }
    return Response.json({
      events: [...held].map(([eventId, event]) => ({ eventId, hookId: HOOK, method: "POST", query: "", headers: {}, body: JSON.stringify(event), bodyEncoding: "utf8", receivedAt: line.receivedAt })),
      hasMore: false,
    });
  }) as typeof fetch;
  type Row = { botId: BotId; at: string } | null;
  let row: Row = { botId: SCOUT, at: madeAt(1) };
  /** What the account says, before this computer has heard it. */
  let news: Row = null;
  let run = 1;
  /** The scouts whose home this computer is. */
  const homes = new Set<BotId>([SCOUT]);
  const start = () => {
    const texting = createBotTexting({
      runId: `run-${run}`,
      texting: () => row,
      pull: async () => {
        if (line.failPull) return false;
        if (news && !line.stalePull) row = news;
        return true;
      },
      isHere: (botId) => homes.has(botId),
      isDeleted: () => false,
      host: async (botId) => {
        if (!homes.has(botId)) throw new Error("this scout doesn't live here");
        line.opened += 1;
        if (line.opening) await line.opening;
        if (line.failHost) throw new Error("the project didn't open");
        return { chat: chat as never, sessionId: CHAT, attachmentsDir: stateDir };
      },
      api: async () => (await line.account, {
        scoutTexts: async () => account.texts,
        connectScoutTexts: async () => ({ hookId: HOOK, at: line.at || undefined }),
        sendScoutText: async (body: CloudScoutTextSend) => {
          if (line.sending) await line.sending;
          if (line.hangs && body.kind === "choices") {
            line.hung += 1;
            return await new Promise(() => {});
          }
          if (line.failSend && body.kind !== "typing") throw new Error("temporary network failure");
          if (line.at && body.at && body.at !== line.at) throw new CloudApiError("This scout isn't being texted.", "not_texting", 409);
          // The server sends a key once per setup, however often it is asked.
          if (body.kind !== "typing" && !sent.some((other) => "key" in other && other.key === body.key && other.at === body.at)) sent.push(body);
          return { ok: true, messageId: body.kind === "choices" ? `poll-${sent.length}` : null };
        },
      }) as never,
      readAccountToken: async () => "token",
      // Nothing listens here: the wake socket fails and each drain below is asked for by a reconnect.
      relayBaseUrl: () => "http://127.0.0.1:9",
      fetchImpl,
      stateDir,
      movingOut: () => line.moving,
      arriving: () => line.arriving,
      logger: { debug() {}, info() {}, warn() {}, error() {} } as unknown as BotTextingDeps["logger"],
      now: () => Date.now(),
    });
    cleanups.push(() => texting.dispose());
    texting.refresh();
    return texting;
  };
  cleanups.push(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let texting = start();
  let at = 1;
  return {
    sent, open, chat, held, account, line, homes,
    texting: () => texting,
    words: () => sent.map((body) => ("text" in body ? body.text : body.kind)),
    /** A text or tap arrives; the row goes and comes back, which reconnects and drains. */
    async arrive(event: Partial<CloudScoutTextEvent> & { id: string }) {
      const botId = (event.botId ?? SCOUT) as BotId;
      const next = row?.botId === botId ? row : { botId, at: madeAt(row ? at += 1 : at) };
      if (line.at && next !== row) line.at = next.at;
      held.set(`d-${event.id}`, { v: 1, type: "text", botId: SCOUT, text: "", files: [], at: line.at || undefined, ...event } as CloudScoutTextEvent);
      row = null;
      texting.refresh();
      row = next;
      texting.refresh();
      await vi.waitFor(() => expect(held.size).toBe(0));
    },
    /** Texting moved to `botId`, and its first text beat the news to this computer. */
    async moved(botId: BotId, event: { id: string; text: string }) {
      row = { botId: SCOUT, at: madeAt(at += 1) };
      news = { botId, at: madeAt(at += 1) };
      line.at = news.at;
      held.set(`d-${event.id}`, { v: 1, type: "text", botId, files: [], at: line.at, ...event });
      texting.refresh();
      await vi.waitFor(() => expect(row).toBe(news));
      await new Promise((resolve) => setImmediate(resolve));
    },
    emit: (...events: Array<Record<string, unknown>>) => {
      for (const event of events) texting.noteEvent({ sessionId: CHAT, timestamp: "", event: event as unknown as AgentChatEvent });
    },
    off() {
      row = null;
      texting.refresh();
    },
    hears() {
      row = news;
      texting.refresh();
    },
    reconnect() {
      const same = row;
      row = null;
      texting.refresh();
      row = same;
      texting.refresh();
    },
    /** Signed in again: the same setup. */
    back() {
      row = { botId: SCOUT, at: madeAt(at) };
      texting.refresh();
    },
    /** Maybe with another phone. */
    setUpAgain() {
      news = null;
      row = { botId: SCOUT, at: madeAt(at += 1) };
      line.at = row.at;
      texting.refresh();
    },
    /** `known`: what the server says of when. */
    setUpUnheard(botId: BotId = SCOUT, known?: string) {
      news = { botId, at: madeAt(at += 1) };
      line.at = known ?? news.at;
    },
    /** The scout moves to another computer, and comes back. */
    leaves() {
      homes.delete(SCOUT);
      texting.refresh();
    },
    returns() {
      homes.add(SCOUT);
      texting.refresh();
    },
    /** `within`: only the service starts again, in the same run of DAEX. */
    restart({ within = false } = {}) {
      if (!within) run += 1;
      texting.dispose();
      texting = start();
    },
  };
}

const read = (id: string) => ({ type: "user_message", text: "note", metadata: { phoneText: { id } } });
const text = (words: string, messageId: string) => ({ type: "text", text: words, messageId });
const done = (turnId: string, status = "completed") => ({ type: "done", turnId, status });
const starts = { type: "status", turnStatus: "started" };
/** Claude's own queue: a text that joins a running turn waits in it, and the scout goes quiet once it is empty (or gone). */
const claude = (scout: ReturnType<typeof setup>) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => vi.useRealTimers());
  return {
    inApp: { type: "user_message", text: "typed in the app" },
    joins: (id: string, steerId: string) => [{ ...read(id), steerId, deliveryState: "inline" }, { type: "command_lifecycle", commandUuid: `u-${steerId}`, steerId, status: "queued" }],
    quiet: async () => { await vi.advanceTimersByTimeAsync(30_000); await vi.waitFor(() => expect(scout.held.size).toBe(0)); },
  };
};
const question = (itemId: string) => ({
  requestId: itemId, itemId, source: "ade", kind: "question", allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false,
  questions: [{ id: "q", question: "Merge now?", options: [{ label: "Merge", value: "merge" }, { label: "Wait", value: "wait" }] }],
} as unknown as PendingInputRequest);

describe("texting a scout from its home computer", () => {
  it("answers each text once with the turn's last message, and nothing the person asked in the app", async () => {
    const scout = setup();
    await scout.arrive({ id: "t1", text: "what shipped?" });
    await scout.arrive({ id: "t1", text: "what shipped?" });
    expect(scout.chat.sendMessage).toHaveBeenCalledTimes(1);
    expect(scout.chat.sendMessage.mock.calls[0]![0]).toMatchObject({ sessionId: CHAT, text: "what shipped?", metadata: { phoneText: { id: "t1" } }, sentByUser: true });

    scout.emit(read("t1"), text("Let me look.", "m1"), { type: "tool_call", tool: "x", itemId: "c1" }, text("**Two** fixes ", "m2"), text("shipped.\n[[refresh-chat]]", "m2"), done("turn-1"));
    await vi.waitFor(() => expect(scout.words()).toEqual(["Two fixes shipped."]));

    scout.emit({ type: "user_message", text: "typed in the app" }, text("App answer.", "m3"), done("turn-2"));
    // A text that joins a running turn: `accepted`, then `inline` once the scout reads it.
    await scout.arrive({ id: "t2", text: "and tests?" });
    scout.emit({ type: "user_message", text: "another in the app" }, { ...read("t2"), steerId: "s1", deliveryState: "accepted" }, text("Working.", "m4"), { ...read("t2"), steerId: "s1", deliveryState: "inline" }, text("Tests pass.", "m5"), done("turn-3"));
    await vi.waitFor(() => expect(scout.words()).toEqual(["Two fixes shipped.", "Tests pass."]));

    // Two texts in a row, read in one turn: both answers go out, though the scout went on to work on the second
    // with a tool. What it wrote on the way to that tool doesn't.
    await scout.arrive({ id: "t3", text: "how many open?" });
    await scout.arrive({ id: "t4", text: "and closed?" });
    scout.emit(
      read("t3"), { ...read("t4"), steerId: "s2", deliveryState: "inline" }, text("Three open.", "m6"),
      { type: "tool_call", tool: "x", itemId: "c2", messageId: "m7" }, text("Counting.", "m8"), { type: "tool_call", tool: "x", itemId: "c3", messageId: "m8" },
      text("Nine closed.", "m9"), done("turn-4"),
    );
    await vi.waitFor(() => expect(scout.words().slice(2)).toEqual(["Three open.", "Nine closed."]));

    // A text handed over just as the turn ends: Claude queues it and answers it in a turn of its own, which it says by
    // starting on it. A turn nobody texted for stays in the app.
    const started = (steerId: string) => ({ type: "command_lifecycle", commandUuid: `u-${steerId}`, steerId, status: "started" });
    await scout.arrive({ id: "t5", text: "how many merged?" });
    await scout.arrive({ id: "t6", text: "and today?" });
    scout.emit(
      read("t5"), { ...read("t6"), steerId: "s3", deliveryState: "inline" }, text("Forty merged.", "m10"), done("turn-5"),
      { ...started("s3"), status: "queued" }, started("s3"), text("Two today.", "m11"), done("turn-6"),
      starts, text("A background check ended.", "m12"), done("turn-7"),
    );
    await vi.waitFor(() => expect(scout.words().slice(4)).toEqual(["Forty merged.", "Two today."]));

    // The computer restarts while one still waits in Claude's queue, which ends with it: the person hears so, once.
    await scout.arrive({ id: "t7", text: "and this week?" });
    await scout.arrive({ id: "t8", text: "who did most?" });
    scout.emit(read("t7"), { ...read("t8"), steerId: "s4", deliveryState: "inline" }, { ...started("s4"), status: "queued" });
    scout.restart();
    await vi.waitFor(() => expect(scout.words().slice(6)).toEqual(["I missed your last text. Can you send it again?"]));
    scout.emit(text("Nine this week.", "m13"), done("turn-8"));
    scout.restart();
    await scout.arrive({ id: "t9", text: "who did most?" });
    scout.emit(read("t9"), text("Moss did.", "m14"), done("turn-9"));
    await vi.waitFor(() => expect(scout.words().slice(7)).toEqual(["Nine this week.", "Moss did."]));
  });

  it("owes nothing for a text Claude never got to", async () => {
    const scout = setup();
    const missed = "I missed your last text. Can you send it again?";
    const queued = (steerId: string) => ({ type: "command_lifecycle", commandUuid: `u-${steerId}`, steerId, status: "queued" });
    const joins = (id: string, steerId: string) => [{ ...read(id), steerId, deliveryState: "inline" }, queued(steerId)];
    const inApp = { type: "user_message", text: "typed in the app" };

    // The person takes a waiting text back in DAEX: the app's own answer stays there.
    await scout.arrive({ id: "t1", text: "never mind this" });
    scout.emit(inApp, ...joins("t1", "s1"), { type: "system_notice", noticeKind: "info", steerId: "s1", message: "Queued message cancelled." }, text("App answer.", "m1"), done("turn-1"));

    // The app's turn fails and takes the queue with it: said once, and not again at a restart days later.
    await scout.arrive({ id: "t2", text: "what broke?" });
    vi.useFakeTimers();
    scout.emit(inApp, ...joins("t2", "s2"), done("turn-2", "failed"));
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    scout.restart();
    await vi.waitFor(() => expect(scout.words()).toEqual([missed]));

    // A restart loses one that joined a turn from the app: the person hears so, and that turn's answer stays in the app.
    await scout.arrive({ id: "t3", text: "and today?" });
    scout.emit(inApp, ...joins("t3", "s3"));
    scout.restart();
    await vi.waitFor(() => expect(scout.words().slice(1)).toEqual([missed]));
    scout.emit(text("Another app answer.", "m3"), done("turn-3"));

    // One left over from a turn that ended takes nothing from the answer a newer text still waits for.
    await scout.arrive({ id: "t4", text: "who?" });
    scout.emit(read("t4"));
    await scout.arrive({ id: "t5", text: "when?" });
    scout.emit(...joins("t5", "s5"), text("Moss.", "m4"), done("turn-4"));
    await vi.waitFor(() => expect(scout.words().slice(2)).toEqual(["Moss."]));
    await scout.arrive({ id: "t6", text: "where?" });
    scout.emit(read("t6"));
    scout.restart();
    await vi.waitFor(() => expect(scout.words().slice(3)).toEqual(["I missed an earlier text. Can you send it again?"]));
    scout.emit(text("Here.", "m5"), done("turn-5"));
    await vi.waitFor(() => expect(scout.words().slice(4)).toEqual(["Here."]));

    // A question answered by text keeps its answer when a waiting text is taken back.
    scout.emit(inApp);
    await scout.arrive({ id: "t7", text: "one more thing" });
    scout.emit(...joins("t7", "s7"));
    scout.open.push(question("q1"));
    scout.emit({ type: "structured_question", itemId: "q1" });
    await vi.waitFor(() => expect(scout.words()).toHaveLength(6));
    await scout.arrive({ id: "t8", text: "Merge" });
    expect(scout.chat.respondToInput).toHaveBeenCalledTimes(1);
    scout.open.length = 0;
    scout.emit({ type: "system_notice", noticeKind: "info", steerId: "s7", message: "Queued message cancelled." }, text("Merged.", "m6"), done("turn-6"));
    await vi.waitFor(() => expect(scout.words().slice(6)).toEqual(["Merged."]));

    // A text that joins the scout's next try after a failure gets its answer, not the failure.
    await scout.arrive({ id: "t9", text: "try it" });
    await scout.arrive({ id: "t10", text: "and check it" });
    vi.useFakeTimers();
    scout.emit(read("t9"), done("turn-7", "failed"), starts, ...joins("t10", "s10"));
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    scout.emit({ ...queued("s10"), status: "started" }, text("Done.", "m7"), done("turn-8"));
    await vi.waitFor(() => expect(scout.words().slice(7)).toEqual(["Done."]));

    // A restart right after a failed turn, before that was said: the person hears of the lost text, and nothing from the app.
    scout.emit(inApp);
    await scout.arrive({ id: "t11", text: "still there?" });
    scout.emit(...joins("t11", "s11"), done("turn-9", "failed"));
    scout.restart();
    await vi.waitFor(() => expect(scout.words().slice(8)).toEqual([missed]));
    scout.emit(inApp, text("A third app answer.", "m8"), done("turn-10"));
    await scout.arrive({ id: "t12", text: "hello?" });
    scout.emit(read("t12"), text("Hi.", "m9"), done("turn-11"));
    await vi.waitFor(() => expect(scout.words().slice(9)).toEqual(["Hi."]));
  });

  it("asks again for a text Claude's queue lost, once the scout has gone quiet without starting on it", async () => {
    const scout = setup();
    const { inApp, joins, quiet } = claude(scout);
    const queue = (steerId: string, status: string) => ({ type: "command_lifecycle", commandUuid: `u-${steerId}`, steerId, status });
    const lastOne = "I missed your last text. Can you send it again?";
    const earlier = "I missed an earlier text. Can you send it again?";

    // Another text is answered on its own, with nothing sent early for the lost one. A restart later has nothing left to say.
    await scout.arrive({ id: "t1", text: "what broke?" });
    scout.emit(inApp, ...joins("t1", "s1"), done("turn-1", "failed"));
    await scout.arrive({ id: "t2", text: "hello?" });
    scout.emit(read("t2"), text("Let me look.", "m1"), text("All good.", "m2"), done("turn-2"));
    await quiet();
    expect(scout.words()).toEqual(["All good.", earlier]);
    scout.restart();

    // Taken back, by Claude's own word for it: the app's answer stays in the app.
    scout.emit(inApp);
    await scout.arrive({ id: "t3", text: "never mind" });
    scout.emit(...joins("t3", "s3"), queue("s3", "cancelled"), text("App answer.", "m3"), done("turn-3"));
    // Stopping the turn that went on doesn't hide what was lost before it.
    scout.emit(inApp);
    await scout.arrive({ id: "t4", text: "and now?" });
    scout.emit(...joins("t4", "s4"), done("turn-4", "failed"), inApp, done("turn-5", "interrupted"));
    await quiet();
    expect(scout.words().slice(2)).toEqual([lastOne]);

    // Claude outlived the failed turn and gets to its texts after all, one by one. Each is answered with its turn's last
    // message, and the one the next failure takes is the only one missed.
    scout.emit(inApp);
    for (const id of ["t5", "t6", "t7"]) await scout.arrive({ id, text: "how many?" });
    scout.emit(...joins("t5", "s5"), ...joins("t6", "s6"), ...joins("t7", "s7"), done("turn-6", "failed"));
    scout.emit(queue("s5", "started"), starts, text("Let me count.", "m4"), text("Three.", "m5"), done("turn-7"));
    scout.emit(queue("s6", "started"), starts, text("Since Monday.", "m6"), done("turn-8"));
    scout.emit(inApp, done("turn-9", "failed"), inApp, text("Another app answer.", "m7"), done("turn-10"));
    await quiet();
    expect(scout.words().slice(3)).toEqual(["Three.", "Since Monday.", lastOne]);
    await scout.arrive({ id: "t8", text: "thanks" });
    scout.emit(read("t8"), text("Sure.", "m8"), done("turn-11"));
    await quiet();
    expect(scout.words().slice(6)).toEqual(["Sure."]);

    // The texting service starts again while a long turn runs: the text behind that turn is not lost.
    scout.emit(inApp);
    await scout.arrive({ id: "t9", text: "still on it?" });
    scout.emit(...joins("t9", "s9"));
    scout.restart({ within: true });
    await quiet();
    scout.emit(done("turn-12"), queue("s9", "started"), text("Yes.", "m9"), done("turn-13"));
    await quiet();
    expect(scout.words().slice(7)).toEqual(["Yes."]);

    // Handed over just as a turn ended, and Claude ends before it gets to it.
    scout.emit(inApp);
    await scout.arrive({ id: "t10", text: "and now?" });
    const [handed, queued] = joins("t10", "s10");
    scout.emit(done("turn-14"), handed!, queued!);
    await quiet();
    expect(scout.words().slice(8)).toEqual([lastOne]);
  });

  it("says a failed turn ran into a problem only when nothing came of it", async () => {
    const scout = setup();
    const { inApp, joins, quiet } = claude(scout);
    const problem = expect.stringContaining("I ran into a problem");

    // The only text in it is taken back meanwhile.
    scout.emit(inApp);
    await scout.arrive({ id: "t1", text: "never mind" });
    scout.emit(...joins("t1", "s1"), done("turn-1", "failed"), { type: "system_notice", noticeKind: "info", steerId: "s1", message: "Queued message cancelled." });
    await quiet();
    expect(scout.words()).toEqual([]);

    // A retry DAEX starts by itself answers one text; the one in Claude's queue is lost.
    await scout.arrive({ id: "t2", text: "what broke?" });
    await scout.arrive({ id: "t3", text: "and why?" });
    scout.emit(read("t2"), ...joins("t3", "s3"), done("turn-2", "failed"));
    scout.emit(starts, text("Let me look.", "m1"), text("The build.", "m2"), done("turn-3"));
    await quiet();
    expect(scout.words()).toEqual(["The build.", "I missed your last text. Can you send it again?"]);

    // DAEX only made room in the conversation after it: nothing came of the text. Nor does a restart in the wait hide that.
    await scout.arrive({ id: "t4", text: "read it all" });
    scout.emit(read("t4"), done("turn-4", "failed"), starts, { type: "context_compact", trigger: "manual" }, done("turn-5"));
    await quiet();
    expect(scout.words().slice(2)).toEqual([problem]);
    await scout.arrive({ id: "t5", text: "again" });
    scout.emit(read("t5"), done("turn-6", "failed"));
    scout.restart();
    await quiet();
    expect(scout.words().slice(3)).toEqual([problem]);

    // The person goes on in the app, where they see the failure: that turn's answer stays there.
    await scout.arrive({ id: "t8", text: "once more" });
    scout.emit(read("t8"), done("turn-10", "failed"), starts, { type: "context_compact", trigger: "manual" }, done("turn-11"));
    scout.emit(inApp, starts, text("App answer.", "m4"), done("turn-12"));
    await quiet();
    expect(scout.words().slice(4)).toEqual([]);

    // So does the answer to a message they send while DAEX makes room, whether Claude or DAEX holds it until then, also
    // when the texting service starts again meanwhile.
    const app = (steerId: string, deliveryState: string) => ({ ...inApp, steerId, deliveryState });
    const claudeStarts = (steerId: string) => ({ type: "command_lifecycle", commandUuid: `u-${steerId}`, steerId, status: "started" });
    await scout.arrive({ id: "t9", text: "once more" });
    scout.emit(read("t9"), done("turn-13", "failed"), starts, app("a1", "inline"), done("turn-14"));
    scout.restart({ within: true });
    scout.emit(claudeStarts("a1"), starts, text("App answer.", "m5"), done("turn-15"));
    await scout.arrive({ id: "t10", text: "once more" });
    scout.emit(read("t10"), done("turn-16", "failed"), starts, app("a2", "queued"), done("turn-17"));
    scout.emit(app("a2", "delivered"), starts, text("App answer.", "m6"), done("turn-18"));
    await quiet();
    expect(scout.words().slice(4)).toEqual([]);
    // Codex starts the turn of a message that waited in its queue before it names the message.
    await scout.arrive({ id: "t13", text: "once more" });
    scout.emit(read("t13"), done("turn-22", "failed"), starts, app("a4", "queued"), done("turn-23"));
    scout.emit(starts, app("a4", "delivered"), text("App answer.", "m8"), done("turn-24"));
    await quiet();
    expect(scout.words().slice(4)).toEqual([]);
    // One that joins a retry doesn't take the text's answer away, nor does a shell command run in it.
    await scout.arrive({ id: "t11", text: "once more" });
    scout.emit(read("t11"), done("turn-19", "failed"), starts, app("a3", "inline"), claudeStarts("a3"), { ...app("a5", "delivered"), text: "!git status" }, text("Both done.", "m7"), done("turn-20"));
    await quiet();
    expect(scout.words().slice(4)).toEqual(["Both done."]);

    // The same, with a text still in the queue of a Claude that lives on: it is answered, and nothing was missed.
    await scout.arrive({ id: "t6", text: "read it all" });
    await scout.arrive({ id: "t7", text: "just the title" });
    scout.emit(read("t6"), ...joins("t7", "s7"), done("turn-7", "failed"), starts, { type: "context_compact", trigger: "manual" }, done("turn-8"));
    scout.emit({ type: "command_lifecycle", commandUuid: "u-s7", steerId: "s7", status: "started" }, starts, text("Moss.", "m3"), done("turn-9"));
    await quiet();
    expect(scout.words().slice(5)).toEqual(["Moss."]);

    // Texting goes off in the wait: nothing is texted any more, nor once it is set up again.
    await scout.arrive({ id: "t12", text: "last one" });
    scout.emit(read("t12"), done("turn-21", "failed"));
    scout.off();
    await quiet();
    scout.setUpAgain();
    await quiet();
    expect(scout.words().slice(6)).toEqual([]);
  });

  it("keeps an answer while signed out, and starts clean once texting is set up again", async () => {
    const scout = setup();
    const { inApp, joins, quiet } = claude(scout);
    await scout.arrive({ id: "t1", text: "what shipped?" });
    scout.emit(read("t1"));
    scout.off();
    scout.emit(text("Two fixes.", "m1"), done("turn-1"));
    await quiet();
    expect(scout.words()).toEqual([]);
    scout.back();
    await quiet();
    scout.emit(inApp, text("App answer.", "m2"), done("turn-2"));
    await quiet();
    expect(scout.words()).toEqual(["Two fixes."]);

    // Off and set up again, maybe with another phone: what the last one was owed, or never got, is not for it.
    await scout.arrive({ id: "t2", text: "and tests?" });
    await scout.arrive({ id: "t3", text: "and docs?" });
    await scout.arrive({ id: "t7", text: "and types?" });
    scout.line.failSend = true;
    scout.emit(read("t2"), text("Tests pass.", "m3"), done("turn-3"), read("t3"));
    await vi.advanceTimersByTimeAsync(60_000);
    scout.emit(text("Docs too.", "m4"), done("turn-4"), read("t7"));
    await vi.advanceTimersByTimeAsync(1_000);
    scout.account.texts = { state: "on", botId: SCOUT, number: "+14155550142", phoneLast4: "0142" } as CloudScoutTexts;
    const check = () => scout.texting().report(SCOUT);
    expect((await check()).next).toContain("didn't go out");
    scout.off();
    scout.setUpAgain();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await check()).toMatchObject({ lastTextToPersonAt: null, next: expect.stringContaining("It works") });
    scout.line.failSend = false;
    scout.emit(text("Types too.", "m8"), done("turn-9"), inApp, text("App answer.", "m5"), done("turn-5"));
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(scout.words().slice(1)).toEqual([]);
    // Nor does the scout get a text the relay still had from before.
    const taken = scout.chat.sendMessage.mock.calls.length;
    scout.line.receivedAt = "2000-01-01T00:00:00.000Z";
    await scout.arrive({ id: "t5", text: "from before", at: undefined });
    scout.line.receivedAt = "";
    await scout.arrive({ id: "t11", text: "also from before", at: madeAt(1) });
    expect(scout.chat.sendMessage).toHaveBeenCalledTimes(taken);

    // The new one starts in the middle of a turn: a text that waits for its end is not lost.
    scout.chat.isCtoThreadBusy.mockResolvedValue(true);
    await scout.arrive({ id: "t4", text: "all good?" });
    scout.emit(...joins("t4", "s4"));
    await quiet();
    await quiet();
    scout.chat.isCtoThreadBusy.mockResolvedValue(false);
    scout.emit(done("turn-6"), { type: "command_lifecycle", commandUuid: "u-s4", steerId: "s4", status: "started" }, starts, text("All good.", "m6"), done("turn-7"));
    await quiet();
    expect(scout.words().slice(1)).toEqual(["All good."]);

    // An answer that didn't go waits for the next try. By then another phone is set up, which this computer hears first.
    await scout.arrive({ id: "t8", text: "one more" });
    scout.line.failSend = true;
    scout.emit(read("t8"), text("One more.", "m9"), done("turn-10"));
    await vi.advanceTimersByTimeAsync(60_000);
    scout.line.failSend = false;
    scout.setUpUnheard();
    scout.line.failPull = true;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    scout.line.failPull = false;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(scout.words().slice(2)).toEqual([]);

    // Set up again while it runs, and the first text beats the news of that to this computer: it is answered.
    await scout.moved(SCOUT, { id: "t6", text: "hello?" });
    await vi.waitFor(() => expect(scout.chat.sendMessage).toHaveBeenCalledTimes(taken + 3));
    scout.emit(read("t6"), text("Hello.", "m7"), done("turn-8"));
    await quiet();
    expect(scout.words().slice(2)).toEqual(["Hello."]);

    // Nor does an answer on its way to the last phone, which the server refuses, count or end the new line.
    await scout.arrive({ id: "t9", text: "bye" });
    let goOut = (): void => {};
    scout.emit(read("t9"));
    await vi.advanceTimersByTimeAsync(100);
    scout.line.sending = new Promise((resolve) => { goOut = resolve; });
    scout.emit(text("Bye.", "m10"), done("turn-11"));
    await vi.advanceTimersByTimeAsync(1_000);
    scout.setUpAgain();
    await vi.advanceTimersByTimeAsync(1_000);
    goOut();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(scout.words().at(-1)).toBe("Hello.");
    expect(await check()).toMatchObject({ lastTextToPersonAt: null, pickingUpTexts: true, next: expect.stringContaining("It works") });
    scout.line.sending = null;

    // Off while a send waits for the account: it goes once texting is back on, not before.
    await scout.arrive({ id: "t10", text: "still there?" });
    scout.emit(read("t10"));
    await vi.advanceTimersByTimeAsync(100);
    let openUp = (): void => {};
    scout.line.account = new Promise((resolve) => { openUp = resolve; });
    scout.emit(text("Still here.", "m11"), done("turn-12"));
    await vi.advanceTimersByTimeAsync(1_000);
    scout.off();
    openUp();
    await quiet();
    expect(scout.words().at(-1)).toBe("Hello.");
    scout.back();
    await quiet();
    expect(scout.words().slice(3)).toEqual(["Still here."]);
  });

  it("keeps what one phone was owed, and what it wrote, from the next, however late this computer hears of that one", async () => {
    const scout = setup();
    const { joins, quiet } = claude(scout);
    const taken = () => scout.chat.sendMessage.mock.calls.map(([args]) => args.text);
    await scout.arrive({ id: "t1", text: "long job" });
    await scout.arrive({ id: "t2", text: "and this" });
    scout.emit(read("t1"), ...joins("t2", "s2"));
    scout.open.push(question("q1"));
    await scout.arrive({ id: "t3", text: "held" });
    await quiet();
    const said = scout.words();
    // This computer restarts, which ends Claude's queue, and can't read the account at first.
    scout.open.splice(0);
    scout.setUpUnheard();
    scout.line.failPull = true;
    scout.restart();
    await quiet();
    scout.line.failPull = false;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect([scout.words(), taken()]).toEqual([said, ["long job", "and this"]]);
    await scout.arrive({ id: "t4", text: "hi from the new one" });
    scout.emit(read("t4"), text("Hi.", "m1"), done("turn-1"));
    await quiet();
    expect(scout.words().slice(said.length)).toEqual(["Hi."]);

    // Set up again while the chat has an older text and a newer one waits for it: whatever becomes of the older one, the newer goes nowhere.
    for (const [nth, settle] of [[1, "refuse"], [2, "take"]] as const) {
      const before = taken().length;
      scout.open.push(question(`q-${nth}`));
      await scout.arrive({ id: `older-${nth}`, text: "older" });
      let settled = (): void => {};
      scout.chat.sendMessage.mockImplementationOnce(() => new Promise<object>((resolve, reject) => { settled = () => (settle === "take" ? resolve({}) : reject(new Error("busy"))); }));
      scout.open.splice(0);
      scout.emit({ type: "pending_input_resolved", itemId: `q-${nth}` });
      await vi.waitFor(() => expect(taken().at(-1)).toBe("older"));
      const newer = scout.arrive({ id: `newer-${nth}`, text: "newer" });
      await vi.advanceTimersByTimeAsync(1_000);
      scout.setUpAgain();
      settled();
      await newer;
      await quiet();
      expect(taken().slice(before)).toEqual(["older"]);
    }

    // The next phone's text beats the news of its setup, on a line that is up (it is read again for a text the chat refused),
    // and the account is read a moment too early: the text says it itself.
    scout.chat.sendMessage.mockRejectedValueOnce(new Error("busy"));
    const tried = scout.arrive({ id: "t7", text: "again" });
    await vi.waitFor(() => expect(taken().at(-1)).toBe("again"));
    scout.held.delete("d-t7");
    await tried;
    scout.setUpUnheard();
    scout.line.stalePull = true;
    scout.held.set("d-t8", { v: 1, type: "text", id: "t8", botId: SCOUT, text: "newest", files: [], at: scout.line.at });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(taken().at(-1)).toBe("newest");
    scout.emit(read("t8"));
    scout.line.stalePull = false;
    await scout.texting().report(SCOUT);
    scout.hears();
    scout.emit(text("Newest.", "m2"), done("turn-2"));
    await quiet();
    expect(scout.words().at(-1)).toBe("Newest.");

    // The same when texting moves to another scout: its text waits on the relay for the news.
    scout.homes.add(OTHER);
    scout.setUpUnheard(OTHER);
    scout.line.stalePull = true;
    scout.held.set("d-t9", { v: 1, type: "text", id: "t9", botId: OTHER, text: "hi, other scout", files: [], at: scout.line.at });
    scout.reconnect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect([taken().at(-1), scout.held.size]).toEqual(["newest", 1]);
    scout.line.stalePull = false;
    await quiet();
    expect(taken().at(-1)).toBe("hi, other scout");
  });

  it("asks the next phone a question the last one was still being sent", async () => {
    const scout = setup();
    const { quiet } = claude(scout);
    await scout.arrive({ id: "t1", text: "ship it" });
    scout.emit(read("t1"));
    let goOut = (): void => {};
    scout.line.sending = new Promise((resolve) => { goOut = resolve; });
    // No choices to tap: it goes out in words, which are kept until they are sent.
    scout.open.push({ ...question("q1"), questions: [{ id: "q", question: "Which port?" }] } as unknown as PendingInputRequest);
    scout.emit({ type: "structured_question", itemId: "q1" });
    await vi.advanceTimersByTimeAsync(1_000);
    scout.setUpAgain();
    const arrives = scout.arrive({ id: "t2", text: "hi" });
    await vi.advanceTimersByTimeAsync(1_000);
    scout.line.sending = null;
    goOut();
    await arrives;
    await quiet();
    expect(scout.words()).toEqual(["Which port?"]);
  });

  it("sends what an older DAEX kept only when it is this setup's", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-texting-"));
    const scout = setup(stateDir);
    const { quiet } = claude(scout);
    const file = path.join(stateDir, "texting.json");
    // It kept no time of setup, so the last text tells.
    const update = (kept: Record<string, unknown> = {}) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), at: undefined, ...kept }));
    const answerKept = async (id: string, words: string) => {
      await scout.arrive({ id, text: "question" });
      scout.line.failSend = true;
      scout.emit(read(id), text(words, `m-${id}`), done(`turn-${id}`));
      await quiet();
      scout.line.failSend = false;
    };
    await answerKept("t1", "One.");
    update();
    scout.restart();
    // The account comes and goes meanwhile: the second connect finds what the first one is still sending.
    scout.off();
    scout.back();
    await quiet();
    expect(scout.words()).toEqual(["One."]);
    await answerKept("t2", "Two.");
    update({ lastTextAt: 0 });
    scout.restart();
    await quiet();
    expect(scout.words()).toEqual(["One."]);

    // A setup from before the server kept its time: the account is read first, and says whether it is still this one.
    scout.line.at = "";
    for (const again of [false, true]) {
      await answerKept(again ? "t4" : "t3", again ? "Four." : "Three.");
      if (again) scout.setUpUnheard(SCOUT, "");
      scout.line.failPull = true;
      scout.restart();
      await quiet();
      expect(scout.words()).toEqual(again ? ["One.", "Three."] : ["One."]);
      scout.line.failPull = false;
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(scout.words()).toEqual(["One.", "Three."]);
    }
  });

  it("forgets a scout that moved to another computer, but not at once", async () => {
    const scout = setup();
    const { joins, quiet } = claude(scout);
    await scout.arrive({ id: "t1", text: "first" });
    await scout.arrive({ id: "t2", text: "second" });
    scout.emit(read("t1"), ...joins("t2", "s2"), text("One.", "m1"), done("turn-1"));
    await vi.advanceTimersByTimeAsync(1_000);
    // As DAEX starts, its home can look like another computer for a moment. Claude still has the second text.
    scout.leaves();
    await quiet();
    scout.returns();
    await vi.advanceTimersByTimeAsync(1_000);
    scout.emit({ type: "command_lifecycle", commandUuid: "u-s2", steerId: "s2", status: "started" }, starts, text("Two.", "m2"), done("turn-2"));
    await quiet();
    expect(scout.words()).toEqual(["One.", "Two."]);

    await scout.arrive({ id: "t3", text: "third" });
    scout.emit(...joins("t3", "s3"));
    scout.leaves();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    scout.returns();
    await quiet();
    expect(scout.words()).toEqual(["One.", "Two."]);
  });

  it("goes by Codex's own labels, whose messages can share an id, and keeps an answer whole while a command reports", async () => {
    const scout = setup();
    const codex = (words: string, itemId: string, phase?: string) => ({ ...text(words, "m1"), itemId, ...(phase ? { phase } : {}) });
    const command = { type: "command", itemId: "c1" };
    await scout.arrive({ id: "t1", text: "how many open?" });
    await scout.arrive({ id: "t2", text: "and closed?" });
    scout.emit(read("t1"), codex("Looking.", "i1", "commentary"), command, codex("Three ", "i2"), command, codex("open.", "i2", "final_answer"));
    // The computer restarts before the second text's turn is done.
    scout.emit({ ...read("t2"), steerId: "s1", deliveryState: "inline" }, codex("Checking.", "i3", "commentary"));
    await vi.waitFor(() => expect(scout.words()).toEqual(["Three open."]));
    scout.restart();
    await new Promise((resolve) => setImmediate(resolve));
    // The note after the answer has no label yet when its command starts.
    scout.emit({ type: "command", itemId: "c2" }, codex("Nine closed.", "i4", "final_answer"), codex("Also checking", "i5"), { type: "command", itemId: "c3" }, codex("All done.", "i6", "final_answer"), done("turn-1"));
    await vi.waitFor(() => expect(scout.words()).toEqual(["Three open.", "Nine closed.", "All done."]));
  });

  it("still answers after a restart in the middle of the turn", async () => {
    const scout = setup();
    await scout.arrive({ id: "t1", text: "how long?" });
    scout.emit(read("t1"));
    scout.restart();
    await new Promise((resolve) => setImmediate(resolve));
    // A restart before the answer left this computer still sends it.
    scout.emit(text("About an hour.", "m1"), done("turn-1"));
    scout.restart();
    await vi.waitFor(() => expect(scout.words()).toEqual(["About an hour."]));
  });

  it("leaves a text for the scout that has just moved to another computer on the relay", async () => {
    const scout = setup();
    await scout.moved(OTHER, { id: "t9", text: "hi, new scout" });
    expect(scout.held.has("d-t9")).toBe(true);
    expect(scout.chat.sendMessage).not.toHaveBeenCalled();
  });

  it("never gives one scout's text to another when texting moves while the text is on its way", async () => {
    const scout = setup();
    scout.homes.add(OTHER);
    const taken = () => scout.chat.sendMessage.mock.calls.map(([args]) => args.text);
    // It waited behind a question, and the scout's chat refuses it after the move.
    scout.open.push(question("q1"));
    await scout.arrive({ id: "t1", text: "only for the first" });
    let refuse = (_error: Error): void => {};
    scout.chat.sendMessage.mockImplementationOnce(() => new Promise<object>((_resolve, reject) => { refuse = reject; }));
    scout.open.splice(0);
    scout.emit({ type: "pending_input_resolved", itemId: "q1" });
    await vi.waitFor(() => expect(taken()).toEqual(["only for the first"]));
    const said = scout.words();
    const moved = scout.arrive({ id: "t2", botId: OTHER, text: "hi, other scout" });
    refuse(new Error("busy"));
    await moved;
    expect(taken()).toEqual(["only for the first", "hi, other scout"]);
    expect(scout.words()).toEqual(said);
    scout.restart();
    await scout.arrive({ id: "t3", botId: OTHER, text: "still there?" });
    expect(taken().slice(2)).toEqual(["still there?"]);

    // A newer text that waited for that one still goes to its own scout, and the other one owes it nothing: what it says in the app stays there.
    scout.open.push(question("q2"));
    await scout.arrive({ id: "t4", text: "first again" });
    let take = (_taken: object): void => {};
    scout.chat.sendMessage.mockImplementationOnce(() => new Promise<object>((resolve) => { take = resolve; }));
    scout.open.splice(0);
    scout.emit({ type: "pending_input_resolved", itemId: "q2" });
    await vi.waitFor(() => expect(taken().slice(3)).toEqual(["first again"]));
    const { opened } = scout.line;
    const newer = scout.arrive({ id: "t5", text: "and this" });
    await vi.waitFor(() => expect(scout.line.opened).toBeGreaterThan(opened));
    const other = scout.arrive({ id: "t6", botId: OTHER, text: "hi again" });
    take({});
    await Promise.all([newer, other]);
    expect(taken().slice(4)).toEqual(["and this", "hi again"]);
    scout.emit(read("t6"), text("Hi.", "m1"), done("turn-1"));
    await vi.waitFor(() => expect(scout.words().at(-1)).toBe("Hi."));
    scout.emit({ type: "user_message", text: "typed in the app" }, { type: "text", phase: "partial_answer", messageId: `${CTO_INTERIM_REPLY_ID_PREFIX}1`, text: "App only." });
    await new Promise((resolve) => setImmediate(resolve));
    expect(scout.words().at(-1)).toBe("Hi.");
  });

  it.each([
    cliChildWaitRequest("child", "permission", "Check the terminal"),
    claudeCloudSignInRequest("machine"),
    { ...cliChildWaitRequest("child", "launch", "Sign in"), providerMetadata: { cloudLaunchSignIn: { launchId: "launch" } } },
  ])("links a mirrored $itemId without taking the Scout's texts as answers", async (request) => {
    const scout = setup();
    await scout.arrive({ id: "start", text: "run it" });
    scout.emit(read("start"));
    const mirror = buildMirroredChildPendingRequest("child", "CLI", request);
    scout.open.push(mirror);
    scout.emit({ type: "structured_question", itemId: mirror.itemId });
    await vi.waitFor(() => expect(scout.words()[0]).toContain("https://"));
    await scout.arrive({ id: "follow", text: "what else is running?" });
    expect(scout.chat.sendMessage.mock.calls.map(([args]) => args.text)).toEqual(["run it", "what else is running?"]);
    expect(scout.chat.respondToInput).not.toHaveBeenCalled();
    expect(scout.sent).toHaveLength(1);
  });

  it("never asks or answers a card that only the person may answer by text", async () => {
    const scout = setup();
    await scout.arrive({ id: "t1", text: "deploy it" });
    scout.emit(read("t1"));
    scout.open.push({
      requestId: "r1", itemId: "secret-1", source: "ade", kind: "question", title: "Paste the production key", allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false,
      questions: [{ id: "q", question: "Production key?", isSecret: true }],
    } as unknown as PendingInputRequest);
    scout.emit({ type: "structured_question", itemId: "secret-1" });
    await vi.waitFor(() => expect(scout.sent).toHaveLength(1));
    expect(scout.words()[0]).toContain("https://");
    expect(JSON.stringify(scout.sent)).not.toContain("production key");

    await scout.arrive({ id: "t2", text: "yes" });
    expect(scout.chat.respondToInput).not.toHaveBeenCalled();

    // A restart left the card open with nobody waiting for it: the text that waited behind it still reaches the scout.
    expect(scout.chat.sendMessage).toHaveBeenCalledTimes(1);
    scout.chat.isPendingInputLeftByRestart.mockReturnValue(true);
    scout.restart();
    const taken = () => scout.chat.sendMessage.mock.calls.map(([args]) => args.text);
    await vi.waitFor(() => expect(taken()).toEqual(["deploy it", "yes"]));

    // Nor is an approval it left open declined by a text about something else.
    scout.open.push({ requestId: "r2", itemId: "tool-1", source: "claude", kind: "approval", questions: [], allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false });
    await scout.arrive({ id: "t3", text: "how is it going?" });
    await vi.waitFor(() => expect(taken()).toEqual(["deploy it", "yes", "how is it going?"]));
    expect(scout.chat.respondToInput).not.toHaveBeenCalled();

    // A text that waited behind a card goes before the newer one that closes a card a restart left open, though the
    // chat takes neither of its first two tries: the newer ones keep their place and use up none of its tries.
    const [secret, approval] = scout.open.splice(0);
    scout.chat.isPendingInputLeftByRestart.mockReturnValue(false);
    scout.open.push(secret!);
    await scout.arrive({ id: "t4", text: "older" });
    scout.open.splice(0, 1, approval!);
    scout.chat.isPendingInputLeftByRestart.mockReturnValue(true);
    for (let i = 0; i < 2; i += 1) scout.chat.sendMessage.mockRejectedValueOnce(new Error("busy"));
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    await scout.arrive({ id: "t5", text: "newer" });
    await scout.arrive({ id: "t6", text: "newest" });
    expect(taken().slice(3)).toEqual(["older"]);
    // Nor does a restart in that wait leave them behind the card, or ask the card that the newest one closes.
    const said = scout.words();
    scout.restart();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(taken().slice(4)).toEqual(["older", "older", "newer", "newest"]);
    expect(scout.words()).toEqual(said);

    // One the chat never takes doesn't hold the others for good: the person hears it, and they go on. A newer one that
    // comes during its first try doesn't use up the others.
    let refuse = (_error: Error): void => {};
    scout.chat.sendMessage.mockImplementation(async ({ text: words }) => { if (words === "stuck") throw new Error("busy"); return {}; });
    scout.chat.sendMessage.mockImplementationOnce(() => new Promise<object>((_resolve, reject) => { refuse = reject; }));
    scout.open.splice(0, 1, secret!);
    scout.chat.isPendingInputLeftByRestart.mockReturnValue(false);
    await scout.arrive({ id: "t7", text: "stuck" });
    scout.open.splice(0);
    scout.emit({ type: "pending_input_resolved", itemId: "secret-1" });
    await vi.waitFor(() => expect(taken().slice(8)).toEqual(["stuck"]));
    const last = scout.arrive({ id: "t8", text: "last" });
    await vi.advanceTimersByTimeAsync(1_000);
    refuse(new Error("busy"));
    await last;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(taken().slice(8)).toEqual(["stuck"]);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(taken().slice(8)).toEqual(["stuck", "stuck", "stuck", "last"]);
    expect(scout.words().at(-1)).toMatch(/^Sorry, I couldn't get to that/);

    // A chat that doesn't open for a while is no try of the text that waits: it goes once the chat opens.
    scout.open.push(secret!);
    await scout.arrive({ id: "t9", text: "patient" });
    const before = scout.words();
    scout.open.splice(0);
    scout.line.failHost = true;
    scout.emit({ type: "pending_input_resolved", itemId: "secret-1" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // A cloud computer stays up, or wakes, for the next try.
    expect(scout.texting().nextWakeAt()! - Date.now()).toBeGreaterThan(0);
    scout.line.failHost = false;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect([taken().slice(12), scout.words(), scout.texting().nextWakeAt()]).toEqual([["patient"], before, null]);

    // One that stays closed ends the tries, also over a restart: the person hears it once, and nothing wakes the computer for it any more.
    scout.open.push(secret!);
    await scout.arrive({ id: "t10", text: "too late" });
    const asked = scout.words();
    scout.open.splice(0);
    scout.line.failHost = true;
    scout.emit({ type: "pending_input_resolved", itemId: "secret-1" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    scout.restart();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect([taken().slice(13), scout.words().slice(asked.length), scout.texting().nextWakeAt()]).toEqual([[], [expect.stringMatching(/^Sorry, I couldn't get to that/)], null]);
  });

  it("asks a question a restart cut off again, and takes a tap for the open one only", async () => {
    const scout = setup();
    await scout.arrive({ id: "t1", text: "ship it" });
    scout.emit(read("t1"));
    scout.open.push(question("q1"));
    scout.line.hangs = true;
    scout.emit({ type: "structured_question", itemId: "q1" });
    await vi.waitFor(() => expect(scout.line.hung).toBe(1));
    scout.line.hangs = false;
    scout.restart();
    await vi.waitFor(() => expect(scout.sent).toHaveLength(1));
    expect(scout.sent[0]).toMatchObject({ kind: "choices", text: "Merge now?", options: ["Merge", "Wait"] });

    await scout.arrive({ id: "c0", type: "choice", messageId: "poll-old", choice: "Merge" } as never);
    expect(scout.chat.respondToInput).not.toHaveBeenCalled();
    await scout.arrive({ id: "c1", type: "choice", messageId: "poll-1", choice: "Wait" } as never);
    expect(scout.chat.respondToInput).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(scout.chat.respondToInput.mock.calls[0]![0])).toContain("wait");

    // Texting goes off while the scout's chat still opens for the next question: that one stays in the app.
    let openUp = (): void => {};
    scout.line.opening = new Promise((resolve) => { openUp = resolve; });
    scout.open.splice(0, 1, question("q2"));
    const { opened } = scout.line;
    const said = scout.words();
    scout.emit({ type: "structured_question", itemId: "q2" });
    await vi.waitFor(() => expect(scout.line.opened).toBeGreaterThan(opened));
    scout.off();
    openUp();
    await new Promise((resolve) => setImmediate(resolve));
    expect(scout.words()).toEqual(said);
  });

  it("sets up through a card only the person can finish, and closes it once their first text is in", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => vi.useRealTimers());
    const scout = setup();
    let answer!: (value: unknown) => void;
    scout.chat.requestChatInput.mockImplementation((args) => {
      scout.open.push({ requestId: "r1", itemId: "card-1", providerMetadata: args.providerMetadata } as unknown as PendingInputRequest);
      return new Promise((resolve) => { answer = resolve; });
    });
    scout.chat.respondToDaexCard.mockImplementation(async () => { answer({ decision: "accept", answers: {} }); });

    const setUp = scout.texting().setUp(SCOUT, "Release");
    await vi.waitFor(() => expect(scout.chat.requestChatInput).toHaveBeenCalled());
    const card = scout.chat.requestChatInput.mock.calls[0]![0];
    expect(isUserOnlyConsentCard(card.providerMetadata)).toBe(true);
    // The number goes from the person's app to the account: the card has no field that hands it to the scout.
    expect(card.questions.every((question: { allowsFreeform?: boolean }) => question.allowsFreeform === false)).toBe(true);
    await expect(card.beforeAccept()).rejects.toThrow();

    const line = { botId: SCOUT, number: "+14155550142", phoneLast4: "0199", link: "sms:+14155550142" };
    scout.account.texts = { state: "pending", ...line } as CloudScoutTexts;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(scout.chat.respondToDaexCard).not.toHaveBeenCalled();

    scout.account.texts = { state: "on", ...line } as CloudScoutTexts;
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(setUp).resolves.toMatchObject({ status: "on" });
    expect(scout.chat.respondToDaexCard.mock.calls[0]![0]).toMatchObject({ itemId: "card-1", decision: "accept" });
  });

  it("starts nothing for a text while DAEX Cloud moves its computer: the relay keeps a new one, and one that waited here goes with the files", async () => {
    const scout = setup();
    scout.open.push({ ...question("secret-1"), questions: [{ id: "q", question: "Production key?", isSecret: true }] } as unknown as PendingInputRequest);
    await scout.arrive({ id: "t1", text: "after that" });
    const { quiet } = claude(scout);
    scout.line.moving = true;
    scout.open.splice(0);
    scout.emit({ type: "pending_input_resolved", itemId: "secret-1" });
    scout.held.set("d-t2", { v: 1, type: "text", botId: SCOUT, id: "t2", text: "and this", files: [], at: scout.line.at });
    scout.reconnect();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([scout.chat.sendMessage.mock.calls.length, [...scout.held.keys()]]).toEqual([0, ["d-t2"]]);

    // The files are on the new computer, whose scouts' homes aren't written for a while yet.
    scout.homes.delete(SCOUT);
    Object.assign(scout.line, { moving: false, arriving: true });
    scout.restart();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    scout.line.arriving = false;
    scout.returns();
    await quiet();
    expect(scout.chat.sendMessage.mock.calls.map(([sent]) => sent.text)).toEqual(["after that", "and this"]);
  });

  it("sets a wake time while a text reply waits to be sent, so a resting computer wakes for it", async () => {
    const scout = setup();
    await scout.arrive({ id: "t1", text: "ping" });
    expect(scout.texting().nextWakeAt()).toBeNull();
    scout.line.failSend = true;
    scout.emit(read("t1"), text("Retry me.", "m1"), done("turn-1"));
    await vi.waitFor(() => expect(scout.texting().nextWakeAt()).toBeGreaterThan(Date.now()));
    expect(scout.words()).toEqual([]);
  });
});
