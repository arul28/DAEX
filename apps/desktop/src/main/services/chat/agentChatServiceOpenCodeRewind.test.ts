import {
  type AgentChatEventEnvelope, createService, dedicatedTranscriptPath, flushAllQueuedTranscriptWrites, fs,
  installRealTranscriptParser, mockState, parseAgentChatTranscript, readPersistedChatState, writeTestTranscriptEnvelopes,
} from "./agentChatService.testHarness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shutdownOpenCodeServers } from "../opencode/openCodeServer";

const MODEL_ID = "opencode/openai/gpt-5.4";
const REWOUND_FILE = { file: "src/rewound.ts", additions: 2, deletions: 1 };
type Turn = { turnId: string; messageId: string };
type Envelope = AgentChatEventEnvelope;
type UserMessage = Extract<Envelope["event"], { type: "user_message" }>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createEventRecorder() {
  const events: Envelope[] = [];
  const waiters: Array<{ from: number; match: (e: Envelope) => boolean; resolve: (e: Envelope) => void }> = [];
  const onEvent = (entry: Envelope): void => {
    events.push(entry);
    for (const waiter of [...waiters]) {
      const found = events.slice(waiter.from).find(waiter.match);
      if (!found) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(found);
    }
  };
  const after = (from: number, match: (e: Envelope) => boolean): Promise<Envelope> => {
    const found = events.slice(from).find(match);
    return found ? Promise.resolve(found) : new Promise((resolve) => { waiters.push({ from, match, resolve }); });
  };
  return { events, onEvent, after };
}

type EventRecorder = ReturnType<typeof createEventRecorder>;

function startService(recorder: EventRecorder) {
  const harness = createService({ onEvent: recorder.onEvent });
  let disposed = false;
  return {
    ...harness,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      harness.service.forceDisposeAll();
    },
  };
}

function installOpenCodeClient(client: any) {
  const diff = vi.fn(async () => [REWOUND_FILE]);
  const stage = vi.fn(async () => ({ files: [REWOUND_FILE] }));
  const commit = vi.fn(async () => ({}));
  client.session.diff = diff;
  client.session.revert = { stage, commit };
  // Resumed-session startup reconciles active work, asks and the goal.
  client.session.active = vi.fn(async () => ({}));
  client.permission.request = { list: vi.fn(async () => ({ data: [] })) };
  client.rpc = { call: vi.fn(async () => ({ output: null })) };
  return { diff, stage, commit };
}

function missingMessageError(sessionID: string, messageID: string): Error {
  return Object.assign(new Error("Message not found"), { _tag: "MessageNotFoundError", sessionID, messageID });
}
function server() {
  const current = mockState.openCodeServer;
  if (!current) throw new Error("OpenCode runtime was not started.");
  return current;
}
function publishSucceeded(sessionID: string): void {
  const { publish } = server();
  publish({ type: "session.execution.started", data: { sessionID } });
  publish({ type: "session.execution.succeeded", data: { sessionID } });
}

function queuePrompt(client: any, id: string): void {
  client.session.prompt.mockImplementationOnce(async ({ sessionID }: { sessionID: string }) => {
    publishSucceeded(sessionID);
    return { id };
  });
}

function queueDeferredPrompt(client: any) {
  const result = deferred<{ id: string }>();
  const entered = deferred<string>();
  client.session.prompt.mockImplementationOnce(({ sessionID }: { sessionID: string }) => {
    entered.resolve(sessionID);
    return result.promise;
  });
  return { entered: entered.promise, resolve: result.resolve, reject: result.reject };
}

function findTurn(recorder: EventRecorder, from: number, match: (event: UserMessage) => boolean): Turn {
  const entry = recorder.events.slice(from).find(({ event }) =>
    event.type === "user_message" && Boolean(event.messageId) && Boolean(event.turnId)
    && (event.deliveryState === undefined || event.deliveryState === "delivered") && match(event));
  if (!entry || entry.event.type !== "user_message" || !entry.event.messageId || !entry.event.turnId) throw new Error("OpenCode opener missing.");
  return { turnId: entry.event.turnId, messageId: entry.event.messageId };
}

async function sendTurn(chat: OpenCodeChat, text: string, openCodeMessageId?: string): Promise<Turn> {
  const from = chat.recorder.events.length;
  if (openCodeMessageId !== undefined) queuePrompt(chat.client, openCodeMessageId);
  const done = chat.recorder.after(from, ({ event }) => event.type === "done");
  await chat.service.sendMessage({ sessionId: chat.sessionId, text }, { awaitDispatch: true });
  const doneEntry = await done;
  if (doneEntry.event.type !== "done") throw new Error("OpenCode turn did not finish.");
  const { turnId } = doneEntry.event;
  const turn = findTurn(chat.recorder, from, (event) => event.turnId === turnId);
  await chat.service.getSessionSummary(chat.sessionId);
  return turn;
}

async function beginDeferredTurn(chat: OpenCodeChat, text: string) {
  const prompt = queueDeferredPrompt(chat.client);
  const from = chat.recorder.events.length;
  const done = chat.recorder.after(from, ({ event }) => event.type === "done");
  const send = chat.service.sendMessage({ sessionId: chat.sessionId, text }, { awaitBackendDispatch: true });
  const sessionID = await prompt.entered;
  return { prompt, done, send, sessionID, turn: findTurn(chat.recorder, from, () => true) };
}

type OpenCodeChat = ReturnType<typeof startService> & {
  recorder: EventRecorder; sessionId: string; client: any; providerSessionId: string; turns: Turn[];
  rewind: ReturnType<typeof installOpenCodeClient>;
};

async function openCodeChat(openCodeMessageIds: readonly string[] = []): Promise<OpenCodeChat> {
  installRealTranscriptParser();
  const recorder = createEventRecorder();
  const harness = startService(recorder);
  try {
    const session = await harness.service.createSession({ laneId: "lane-1", provider: "opencode", model: "", modelId: MODEL_ID });
    // The lazy runtime starts on its first turn; the harness default prompt has no id.
    const seedDone = recorder.after(recorder.events.length, ({ event }) => event.type === "done");
    await harness.service.sendMessage({ sessionId: session.id, text: "Start the OpenCode runtime." }, { awaitDispatch: true });
    await seedDone;
    await harness.service.getSessionSummary(session.id);
    const { client } = server();
    const chat: OpenCodeChat = {
      ...harness, recorder, sessionId: session.id, client, rewind: installOpenCodeClient(client),
      providerSessionId: readPersistedChatState(session.id).providerSessionId as string, turns: [],
    };
    if (!chat.providerSessionId) throw new Error("OpenCode did not persist a session id.");
    for (const id of openCodeMessageIds) chat.turns.push(await sendTurn(chat, `Turn ${chat.turns.length + 1}`, id));
    return chat;
  } catch (error) {
    harness.dispose();
    throw error;
  }
}

async function withChat<T>(ids: readonly string[], run: (chat: OpenCodeChat) => Promise<T>): Promise<T> {
  const chat = await openCodeChat(ids);
  try { return await run(chat); } finally { chat.dispose(); shutdownOpenCodeServers(); }
}

async function restartChat(chat: OpenCodeChat) {
  await flushAllQueuedTranscriptWrites();
  chat.dispose();
  const restarted = startService(chat.recorder);
  return { restarted, resumed: { ...chat, service: restarted.service } };
}

const rewind = (chat: Pick<OpenCodeChat, "service" | "sessionId">, messageId: string, dryRun = false) =>
  chat.service.rewindFiles({ sessionId: chat.sessionId, userMessageId: messageId, dryRun });

async function persistedRewindPoints(chat: Pick<OpenCodeChat, "service" | "sessionId">) {
  // Yield through a real read so a queued coalesced metadata write lands first.
  await chat.service.getSessionSummary(chat.sessionId);
  return readPersistedChatState(chat.sessionId).rewindPointIds ?? {};
}

function userOpener(recorder: EventRecorder, turnId: string): Envelope {
  const entry = recorder.events.find(({ event }) =>
    event.type === "user_message" && event.turnId === turnId && event.messageId
    && (event.deliveryState === undefined || event.deliveryState === "delivered"));
  if (!entry) throw new Error("Missing opener.");
  return entry;
}

afterEach(() => { shutdownOpenCodeServers(); vi.useRealTimers(); });

describe("OpenCode rewind points", () => {
  it("prunes the committed target and later turns while earlier points remain usable", async () => {
    await withChat(["oc-msg-1", "oc-msg-2", "oc-msg-3"], async (chat) => {
      const [earlier, target, later] = chat.turns as [Turn, Turn, Turn];
      const sessionID = chat.providerSessionId;
      expect(await persistedRewindPoints(chat)).toEqual({
        [earlier.turnId]: "oc-msg-1", [target.turnId]: "oc-msg-2", [later.turnId]: "oc-msg-3",
      });

      expect(await rewind(chat, target.messageId, true)).toMatchObject({ canRewind: true, dryRun: true });
      expect(chat.rewind.diff).toHaveBeenCalledWith({ sessionID, from: "oc-msg-2" });
      expect(chat.rewind.commit).not.toHaveBeenCalled();
      expect(await rewind(chat, target.messageId)).toMatchObject({
        canRewind: true, dryRun: false, filesChanged: [REWOUND_FILE.file],
      });
      expect(chat.rewind.stage).toHaveBeenCalledWith({ sessionID, messageID: "oc-msg-2", files: true });
      expect(chat.rewind.commit).toHaveBeenCalledWith({ sessionID });
      expect(await persistedRewindPoints(chat)).toEqual({ [earlier.turnId]: "oc-msg-1" });

      chat.rewind.diff.mockClear();
      chat.rewind.stage.mockClear();
      chat.rewind.commit.mockClear();
      for (const [messageId, dryRun] of [[target.messageId, true], [later.messageId, true], [later.messageId, false]] as const) {
        expect(await rewind(chat, messageId, dryRun)).toMatchObject({ canRewind: false, dryRun });
      }
      expect(chat.rewind.diff).not.toHaveBeenCalled();
      expect(chat.rewind.stage).not.toHaveBeenCalled();
      expect(chat.rewind.commit).not.toHaveBeenCalled();

      expect(await rewind(chat, earlier.messageId, true)).toMatchObject({ canRewind: true, dryRun: true });
      expect(chat.rewind.diff).toHaveBeenCalledWith({ sessionID, from: "oc-msg-1" });
      expect(await rewind(chat, earlier.messageId)).toMatchObject({ canRewind: true, dryRun: false });
      expect(chat.rewind.stage).toHaveBeenCalledWith({ sessionID, messageID: "oc-msg-1", files: true });
      expect(await persistedRewindPoints(chat)).toEqual({});
    });
  });

  it("keeps a resumed session's points across restart for preview then apply", async () => {
    await withChat(["oc-msg-1", "oc-msg-2"], async (chat) => {
      const [earlier, target] = chat.turns as [Turn, Turn];
      const expected = { [earlier.turnId]: "oc-msg-1", [target.turnId]: "oc-msg-2" };
      expect(await persistedRewindPoints(chat)).toEqual(expected);
      const { restarted, resumed } = await restartChat(chat);
      try {
        expect(await rewind(resumed, target.messageId, true)).toMatchObject({ canRewind: true, dryRun: true });
        expect(chat.rewind.diff).toHaveBeenCalledWith({ sessionID: chat.providerSessionId, from: "oc-msg-2" });
        expect(await persistedRewindPoints(resumed)).toEqual(expected);
        expect(await rewind(resumed, target.messageId)).toMatchObject({ canRewind: true, dryRun: false });
        expect(chat.rewind.stage).toHaveBeenCalledWith({
          sessionID: chat.providerSessionId, messageID: "oc-msg-2", files: true,
        });
        expect(chat.rewind.commit).toHaveBeenCalledWith({ sessionID: chat.providerSessionId });
        expect(await persistedRewindPoints(resumed)).toEqual({ [earlier.turnId]: "oc-msg-1" });
      } finally { restarted.dispose(); }
    });
  });

  it.each(["detached", "resumed", "replaced"] as const)(
    "applies a late commit only to its original session after restart (%s)",
    async (mode) => {
      await withChat(["oc-1", "oc-2", "oc-3"], async (chat) => {
        const [earlier, target, later] = chat.turns as [Turn, Turn, Turn];
        const entered = deferred<void>();
        const finish = deferred<void>();
        chat.rewind.commit.mockImplementationOnce(async () => {
          entered.resolve();
          await finish.promise;
          return {};
        });
        const applying = rewind(chat, target.messageId);
        await entered.promise;
        await chat.service.restartSession({ sessionId: chat.sessionId });
        const expected: Record<string, string> = {};
        if (mode === "replaced") mockState.openCodeMissingSessionIds.add(chat.providerSessionId);
        else expected[earlier.turnId] = "oc-1";
        if (mode !== "detached") {
          const fresh = await sendTurn(chat, "New turn after restart", "oc-new");
          expected[fresh.turnId] = "oc-new";
          const resumed = readPersistedChatState(chat.sessionId).providerSessionId;
          expect(resumed === chat.providerSessionId).toBe(mode === "resumed");
        }
        const pending = mode === "resumed" ? await beginDeferredTurn(chat, "New pending turn") : null;
        if (pending) {
          publishSucceeded(pending.sessionID);
          await pending.done;
        }
        finish.resolve();
        expect(await applying).toMatchObject({ canRewind: true });
        if (pending) {
          pending.prompt.resolve({ id: "oc-pending" });
          await pending.send;
          expected[pending.turn.turnId] = "oc-pending";
        }
        expect(await persistedRewindPoints(chat)).toEqual(expected);
        for (const turn of [target, later]) {
          expect(await rewind(chat, turn.messageId, true)).toMatchObject({ canRewind: false });
        }
        expect(chat.rewind.diff).not.toHaveBeenCalled();
      });
    },
  );

  it("refuses stale points when a missing session is replaced on startup without provider calls", async () => {
    await withChat(["oc-msg-stale"], async (chat) => {
      const [stale] = chat.turns as [Turn];
      expect(await persistedRewindPoints(chat)).toEqual({ [stale.turnId]: "oc-msg-stale" });
      const createsBefore = chat.client.session.create.mock.calls.length;
      const { restarted, resumed } = await restartChat(chat);
      try {
        mockState.openCodeMissingSessionIds.add(chat.providerSessionId);
        expect(await rewind(resumed, stale.messageId, true)).toMatchObject({ canRewind: false, dryRun: true });
        expect(chat.client.session.get).toHaveBeenCalledWith({ sessionID: chat.providerSessionId });
        expect(chat.client.session.create.mock.calls.length).toBeGreaterThan(createsBefore);
        expect(chat.client.session.diff).not.toHaveBeenCalled();
        expect(chat.client.session.revert.stage).not.toHaveBeenCalled();
        expect(chat.client.session.revert.commit).not.toHaveBeenCalled();
        expect(readPersistedChatState(chat.sessionId).providerSessionId).not.toBe(chat.providerSessionId);
        expect(await persistedRewindPoints(resumed)).toEqual({});
        expect(await rewind(resumed, stale.messageId)).toMatchObject({ canRewind: false, dryRun: false });
        expect(chat.client.session.diff).not.toHaveBeenCalled();
        expect(chat.client.session.revert.stage).not.toHaveBeenCalled();
        expect(chat.client.session.revert.commit).not.toHaveBeenCalled();
      } finally { restarted.dispose(); }
    });
  });

  it.each([["preview", "diff"], ["apply", "stage"]] as const)(
    "removes only the missing target point on matching MessageNotFoundError during %s and rethrows the original error",
    async (_label, phase) => {
      await withChat(["oc-msg-target", "oc-msg-later"], async (chat) => {
        const [target, later] = chat.turns as [Turn, Turn];
        const sessionID = chat.providerSessionId;
        const error = missingMessageError(sessionID, "oc-msg-target");
        if (phase === "diff") chat.rewind.diff.mockRejectedValueOnce(error);
        else chat.rewind.stage.mockRejectedValueOnce(error);
        await expect(rewind(chat, target.messageId, phase === "diff")).rejects.toBe(error);
        if (phase === "diff") {
          expect(chat.rewind.diff).toHaveBeenCalledWith({ sessionID, from: "oc-msg-target" });
          expect(chat.rewind.stage).not.toHaveBeenCalled();
        } else {
          expect(chat.rewind.stage).toHaveBeenCalledWith({
            sessionID, messageID: "oc-msg-target", files: true,
          });
        }
        expect(chat.rewind.commit).not.toHaveBeenCalled();
        expect(await persistedRewindPoints(chat)).toEqual({ [later.turnId]: "oc-msg-later" });
        chat.rewind.diff.mockClear();
        expect(await rewind(chat, later.messageId, true)).toMatchObject({ canRewind: true, dryRun: true });
        expect(chat.rewind.diff).toHaveBeenCalledWith({ sessionID, from: "oc-msg-later" });
      });
    },
  );

  it.each(["diff", "stage"] as const)("forgets a confirmed missing message across restart during %s", async (phase) => {
    await withChat(["oc-1", "oc-2"], async (chat) => {
      const [earlier, target] = chat.turns as [Turn, Turn];
      const missing = missingMessageError(chat.providerSessionId, "oc-2");
      chat.rewind[phase].mockImplementationOnce(async () => {
        await chat.service.restartSession({ sessionId: chat.sessionId });
        if (phase === "stage") {
          expect(await rewind(chat, earlier.messageId, true)).toMatchObject({ canRewind: true });
        }
        throw missing;
      });
      await expect(rewind(chat, target.messageId, phase === "diff")).rejects.toBe(missing);
      expect(chat.rewind.commit).not.toHaveBeenCalled();
      expect(await persistedRewindPoints(chat)).toEqual({ [earlier.turnId]: "oc-1" });
      expect(await rewind(chat, earlier.messageId, true)).toMatchObject({ canRewind: true });
    });
  });

  it("leaves every point intact for mismatched or unrelated failures and a failed commit", async () => {
    await withChat(["oc-msg-target", "oc-msg-later"], async (chat) => {
      const [target, later] = chat.turns as [Turn, Turn];
      const sessionID = chat.providerSessionId;
      const baseline = { [target.turnId]: "oc-msg-target", [later.turnId]: "oc-msg-later" };
      const expectBaseline = async (): Promise<void> => { expect(await persistedRewindPoints(chat)).toEqual(baseline); };
      const previewRejects = async (error: Error): Promise<void> => {
        chat.rewind.diff.mockRejectedValueOnce(error);
        await expect(rewind(chat, target.messageId, true)).rejects.toBe(error);
        await expectBaseline();
      };
      await previewRejects(missingMessageError("opencode-v2-session-other", "oc-msg-target"));
      await previewRejects(missingMessageError(sessionID, "other-message"));
      await previewRejects(Object.assign(new Error("busy"), { _tag: "SessionBusyError", sessionID, messageID: "oc-msg-target" }));
      await previewRejects(new Error("transport failed"));
      expect(chat.rewind.stage).not.toHaveBeenCalled();
      expect(chat.rewind.commit).not.toHaveBeenCalled();

      const stageMismatch = missingMessageError(sessionID, "other-message");
      chat.rewind.stage.mockRejectedValueOnce(stageMismatch);
      await expect(rewind(chat, target.messageId)).rejects.toBe(stageMismatch);
      expect(chat.rewind.commit).not.toHaveBeenCalled();
      await expectBaseline();

      const stageCalls = chat.rewind.stage.mock.calls.length;
      const commitFailure = Object.assign(new Error("commit failed"), { _tag: "SessionBusyError" });
      chat.rewind.commit.mockRejectedValueOnce(commitFailure);
      await expect(rewind(chat, target.messageId)).rejects.toBe(commitFailure);
      expect(chat.rewind.stage.mock.calls.length).toBe(stageCalls + 1);
      expect(chat.rewind.commit).toHaveBeenCalledTimes(1);
      expect(chat.rewind.commit).toHaveBeenCalledWith({ sessionID });
      await expectBaseline();
      chat.rewind.diff.mockClear();
      expect(await rewind(chat, target.messageId, true)).toMatchObject({ canRewind: true, dryRun: true });
      expect(chat.rewind.diff).toHaveBeenCalledWith({ sessionID, from: "oc-msg-target" });
    });
  });

  it("preserves earlier points across a late failed steer row and out-of-order timestamps", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await withChat([], async (chat) => {
      vi.setSystemTime(new Date("2027-01-01T00:00:01.000Z"));
      const earlierRun = await beginDeferredTurn(chat, "Earlier turn");
      const steerPrompt = queueDeferredPrompt(chat.client);
      const steerSend = chat.service.steer({ sessionId: chat.sessionId, text: "Late steer" });
      expect(await steerPrompt.entered).toBe(chat.providerSessionId);
      publishSucceeded(earlierRun.sessionID);
      await earlierRun.done;
      earlierRun.prompt.resolve({ id: "oc-msg-1" });
      await earlierRun.send;

      vi.setSystemTime(new Date("2027-01-01T00:00:10.000Z"));
      const target = await sendTurn(chat, "Target turn", "oc-msg-2");
      vi.setSystemTime(new Date("2027-01-01T00:00:05.000Z"));
      const later = await sendTurn(chat, "Later turn", "oc-msg-3");
      steerPrompt.reject(new Error("steer refused"));
      await expect(steerSend).rejects.toThrow("steer refused");
      await flushAllQueuedTranscriptWrites();

      const failedSteer = chat.recorder.events.findIndex(({ event }) =>
        event.type === "user_message" && event.deliveryState === "failed" && event.turnId === earlierRun.turn.turnId);
      const laterOpener = chat.recorder.events.findIndex(({ event }) =>
        event.type === "user_message" && event.turnId === later.turnId && event.deliveryState === undefined);
      expect(laterOpener).toBeGreaterThanOrEqual(0);
      expect(failedSteer).toBeGreaterThan(laterOpener);
      expect(Date.parse(userOpener(chat.recorder, later.turnId).timestamp))
        .toBeLessThan(Date.parse(userOpener(chat.recorder, target.turnId).timestamp));
      expect(await persistedRewindPoints(chat)).toEqual({
        [earlierRun.turn.turnId]: "oc-msg-1", [target.turnId]: "oc-msg-2", [later.turnId]: "oc-msg-3",
      });
      expect(await rewind(chat, target.messageId)).toMatchObject({ canRewind: true, dryRun: false });
      expect(await persistedRewindPoints(chat)).toEqual({ [earlierRun.turn.turnId]: "oc-msg-1" });
      expect(await rewind(chat, earlierRun.turn.messageId, true)).toMatchObject({ canRewind: true, dryRun: true });
      expect(chat.rewind.diff).toHaveBeenCalledWith({ sessionID: chat.providerSessionId, from: "oc-msg-1" });
    });
  });

  it.each([
    ["while revert.stage is pending", "stage"], ["after revert.commit resolves", "commit"],
    ["after the runtime is replaced", "runtime"],
  ] as const)("drops a stale late prompt admission %s", async (_label, mode) => {
    await withChat(["oc-msg-1"], async (chat) => {
      const [target] = chat.turns as [Turn];
      const lateRun = await beginDeferredTurn(chat, "Late turn");
      publishSucceeded(lateRun.sessionID);
      await lateRun.done;
      expect(await persistedRewindPoints(chat)).toEqual({ [target.turnId]: "oc-msg-1" });

      const stageEntered = deferred<void>();
      const stageGate = deferred<void>();
      if (mode === "stage") {
        chat.rewind.stage.mockImplementationOnce(async () => {
          stageEntered.resolve();
          await stageGate.promise;
          return { files: [REWOUND_FILE] };
        });
      }
      const rewindPromise = mode === "runtime" ? null : rewind(chat, target.messageId);
      if (mode === "stage") {
        await stageEntered.promise;
        lateRun.prompt.resolve({ id: "oc-msg-2" });
        await lateRun.send;
        expect(await persistedRewindPoints(chat)).toEqual({
          [target.turnId]: "oc-msg-1", [lateRun.turn.turnId]: "oc-msg-2",
        });
        stageGate.resolve();
        expect(await rewindPromise).toMatchObject({ canRewind: true });
      } else if (mode === "commit") {
        expect(await rewindPromise).toMatchObject({ canRewind: true });
        lateRun.prompt.resolve({ id: "oc-msg-2" });
        await lateRun.send;
      } else {
        await chat.service.restartSession({ sessionId: chat.sessionId });
        expect(await rewind(chat, target.messageId, true)).toMatchObject({ canRewind: true, dryRun: true });
        lateRun.prompt.resolve({ id: "oc-msg-2" });
        await lateRun.send;
      }
      chat.rewind.diff.mockClear();
      expect(await rewind(chat, lateRun.turn.messageId, true)).toMatchObject({ canRewind: false, dryRun: true });
      expect(chat.rewind.diff).not.toHaveBeenCalled();
      expect(await persistedRewindPoints(chat)).toEqual(
        mode === "runtime" ? { [target.turnId]: "oc-msg-1" } : {},
      );
    });
  });

  it("keeps an earlier pending admission when a later turn is rewound, then records its point", async () => {
    await withChat([], async (chat) => {
      const earlierRun = await beginDeferredTurn(chat, "Earlier pending turn");
      publishSucceeded(earlierRun.sessionID);
      await earlierRun.done;
      const target = await sendTurn(chat, "Later target turn", "oc-msg-target");
      expect(await persistedRewindPoints(chat)).toEqual({ [target.turnId]: "oc-msg-target" });
      expect(await rewind(chat, target.messageId)).toMatchObject({ canRewind: true, dryRun: false });
      expect(await persistedRewindPoints(chat)).toEqual({});
      earlierRun.prompt.resolve({ id: "oc-msg-earlier" });
      await earlierRun.send;
      expect(await persistedRewindPoints(chat)).toEqual({ [earlierRun.turn.turnId]: "oc-msg-earlier" });
      expect(await rewind(chat, earlierRun.turn.messageId, true)).toMatchObject({ canRewind: true, dryRun: true });
      expect(chat.rewind.diff).toHaveBeenCalledWith({ sessionID: chat.providerSessionId, from: "oc-msg-earlier" });
    });
  });

  it.each(["reset", "missing"] as const)(
    "preserves ambiguous later points when an opener sequence is %s",
    async (mode) => {
      await withChat(["oc-msg-1", "oc-msg-2", "oc-msg-3"], async (chat) => {
        const [earlier, target, later] = chat.turns as [Turn, Turn, Turn];
        await flushAllQueuedTranscriptWrites();
        const envelopes = parseAgentChatTranscript(fs.readFileSync(dedicatedTranscriptPath(chat.sessionId), "utf8"));
        const findOpener = (turnId: string) => envelopes.find(({ event }) =>
          event.type === "user_message" && event.turnId === turnId && event.messageId
          && (event.deliveryState === undefined || event.deliveryState === "delivered"));
        const first = findOpener(earlier.turnId);
        const targetOpener = findOpener(target.turnId);
        if (!first || !targetOpener || typeof first.sequence !== "number" || typeof targetOpener.sequence !== "number") {
          throw new Error("Expected numbered opener envelopes in the persisted transcript.");
        }
        expect(first.sequence).toBeLessThan(targetOpener.sequence);
        if (mode === "reset") targetOpener.sequence = first.sequence;
        else delete targetOpener.sequence;
        writeTestTranscriptEnvelopes(chat.sessionId, envelopes);
        expect(await rewind(chat, target.messageId)).toMatchObject({ canRewind: true, dryRun: false });
        expect(await persistedRewindPoints(chat)).toEqual({
          [earlier.turnId]: "oc-msg-1", [later.turnId]: "oc-msg-3",
        });
      });
    },
  );
});
