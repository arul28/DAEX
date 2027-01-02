import {
  AgentChatEventEnvelope,
  claudeSdkCreateSessionCompat,
  createService,
  fs,
  installClaudeResponseFixture,
  mockState,
  path,
  tmpRoot,
  waitForEvent,
} from "./agentChatService.testHarness";
import { formatChatMentionToken } from "../../../shared/chatMentions";
import { formatThreadReviewBlock } from "../../../shared/threadComments";
import { describe, expect, it, vi } from "vitest";

type Service = ReturnType<typeof createService>["service"];

async function startHeldClaudeTurn() {
  const events: AgentChatEventEnvelope[] = [];
  const send = vi.fn().mockResolvedValue(undefined);
  const setPermissionMode = vi.fn().mockResolvedValue(undefined);
  let streamCall = 0;
  let finishActiveTurn!: () => void;
  const activeTurnGate = new Promise<void>((resolve) => { finishActiveTurn = resolve; });

  const stream = vi.fn(() => (async function* () {
    streamCall += 1;
    if (streamCall === 1) {
      yield { type: "system", subtype: "init", session_id: "sdk-thread-comments", slash_commands: [] };
      return;
    }
    if (streamCall === 2) {
      yield {
        type: "assistant",
        message: { content: [{ type: "text", text: "Still working" }], usage: { input_tokens: 1, output_tokens: 1 } },
      };
      await activeTurnGate;
      yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
      return;
    }
    yield {
      type: "assistant",
      message: { content: [{ type: "text", text: "Delivered" }], usage: { input_tokens: 1, output_tokens: 1 } },
    };
    yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
  })());

  vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
    send,
    stream,
    close: vi.fn(),
    sessionId: "sdk-thread-comments",
    setPermissionMode,
  } as any);

  const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
  const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
  const activeTurn = service.runSessionTurn({ sessionId: session.id, text: "Foreground work", timeoutMs: 15_000 });
  await waitForEvent(
    events,
    (event): event is AgentChatEventEnvelope =>
      event.event.type === "text" && event.event.text.includes("Still working"),
  );
  return { service, session, events, activeTurn, finishActiveTurn, send };
}

function createComment(service: Service, sessionId: string, clientId?: string) {
  return service.createThreadComment({
    sessionId,
    messageKey: "message:1",
    messageExcerpt: "an earlier reply",
    anchor: { kind: "text", quote: "the quoted part", prefix: "", suffix: "" },
    body: "my note",
    ...(clientId ? { clientId } : {}),
  });
}

describe("thread comments riding a steer", () => {
  it("settles a personal Codex review with a machine mention and image independently of background reports", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (e: AgentChatEventEnvelope) => events.push(e) });
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
    await service.sendMessage({ sessionId, text: "Start." }, { awaitDispatch: true });
    const relay = (text: string) => service.steer({
      sessionId, text, dispatchMode: "inline", metadata: { agentRelay: { fromSessionId: "crew" } },
    });
    const before = await relay("Running checks.");
    const source = "ade-proof://11111111-2222-4333-8444-555555555555";
    await service.createThreadComment({
      sessionId, messageKey: "message:1", messageExcerpt: "Preview", body: "Check this",
      anchor: { kind: "media", mediaKind: "image", source, label: "Preview", mediaIndex: 0 },
    });
    const image = { type: "image" as const, path: path.join(tmpRoot, "review.png") };
    fs.writeFileSync(image.path, "synthetic");
    const text = "Use " + formatChatMentionToken("machine", "desk") + " [Image #1]";
    const args = {
      sessionId, text, attachments: [image], dispatchMode: "inline" as const, includeThreadComments: true, clientSendId: "review-send",
    };
    const mine = await service.steerUserMessage(args);
    const after = await relay("Checks done.");
    const requests = () => mockState.codexRequestPayloads.filter((p) => p.method === "turn/steer");
    const sent = requests()[1]!.params as { clientUserMessageId: string; input: unknown[] };
    expect(sent.clientUserMessageId).toBe(mine.steerId);
    expect(JSON.stringify(sent.input)).toContain(source);
    expect(sent.input).toContainEqual(expect.objectContaining({ type: "localImage" }));
    const item = (clientId: string) => ({ id: clientId, type: "userMessage", clientId, content: [] });
    mockState.emitCodexPayload({ method: "item/started", params: { turnId: "turn-1", item: item(after.steerId) } });
    mockState.emitCodexPayload({ method: "turn/completed", params: { turn: {
      id: "turn-1", status: "completed", items: [item(mine.steerId), item(after.steerId)],
    } } });
    const latest = (id: string) => events.findLast(({ event }) => event.type === "user_message" && event.steerId === id)?.event;
    await vi.waitFor(() => expect(latest(before.steerId)).toMatchObject({ deliveryState: "unconfirmed" }));
    expect(latest(mine.steerId)).toMatchObject({
      deliveryState: "processed", text: expect.stringContaining(source), displayText: text, attachments: [image],
    });
    expect(latest(after.steerId)).toMatchObject({ deliveryState: "processed" });
    expect((await service.steerUserMessage(args)).steerId).toBe(mine.steerId);
    expect(requests()).toHaveLength(3);
    expect(mockState.codexRequestPayloads.filter((p) => p.method === "turn/start")).toHaveLength(1);
    service.forceDisposeAll();
  });

  it("puts the comments back when a full queue drops the steer", async () => {
    const { service, session, activeTurn, finishActiveTurn } = await startHeldClaudeTurn();
    // Fill Claude's pending-steer queue so the next steer is refused.
    for (let i = 0; i < 10; i += 1) {
      await service.steer({ sessionId: session.id, text: `filler ${i}` });
    }
    await createComment(service, session.id);

    const dropped = await service.steer({
      sessionId: session.id,
      text: "carry my comments",
      includeThreadComments: true,
    });

    expect(dropped).toMatchObject({ queued: false, reason: "queue_full" });
    // The drop delivered nothing, so the comments are still pending.
    expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(1);
    finishActiveTurn();
    await activeTurn;
    service.forceDisposeAll();
  });

  it("puts the comments back when a queued steer is cancelled, and never takes one the steer excludes", async () => {
    const { service, session, activeTurn, finishActiveTurn } = await startHeldClaudeTurn();
    await createComment(service, session.id);
    // The sender shows this one as failed to save: it stays on the host.
    const excluded = await createComment(service, session.id, "client-failed");

    const queued = await service.steer({
      sessionId: session.id,
      text: "carry my comments",
      includeThreadComments: true,
      excludeThreadCommentClientIds: ["client-failed"],
    });
    expect(queued).toMatchObject({ queued: true, steerId: expect.any(String) });
    expect(service.listThreadComments({ sessionId: session.id }).map((comment) => comment.id)).toEqual([excluded.id]);

    await service.cancelSteer({ sessionId: session.id, steerId: queued.steerId });

    expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(2);
    finishActiveTurn();
    await activeTurn;
    service.forceDisposeAll();
  });

  it("puts the comments back when a queued steer is emptied", async () => {
    const { service, session, activeTurn, finishActiveTurn } = await startHeldClaudeTurn();
    await createComment(service, session.id);

    const queued = await service.steer({
      sessionId: session.id,
      text: "carry my comments",
      includeThreadComments: true,
    });
    expect(queued.queued).toBe(true);
    expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(0);

    await service.editSteer({ sessionId: session.id, steerId: queued.steerId, text: "   " });

    expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(1);
    finishActiveTurn();
    await activeTurn;
    service.forceDisposeAll();
  });

  it("leaves the comments spent after the steer has been delivered", async () => {
    const { service, session, activeTurn, finishActiveTurn } = await startHeldClaudeTurn();
    await createComment(service, session.id);

    // Inline dispatch delivers the steer without ever queueing it, so there is
    // no queued review to restore.
    const delivered = await service.steer({
      sessionId: session.id,
      text: "carry my comments",
      includeThreadComments: true,
      dispatchMode: "inline",
    });
    expect(delivered).toMatchObject({ queued: false });
    expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(0);

    await service.cancelSteer({ sessionId: session.id, steerId: delivered.steerId });
    expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(0);
    finishActiveTurn();
    await activeTurn;
    service.forceDisposeAll();
  });
});

describe("thread review block ordering", () => {
  it("keeps the review block first when a pasted prompt is folded into the send", async () => {
    const { service, send, events } = createServiceWithClaudeResponse();
    const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    const block = formatThreadReviewBlock([{
      messageExcerpt: "an earlier reply",
      anchor: { kind: "text", quote: "the quoted part", prefix: "", suffix: "" },
      body: "my note",
    }])!;
    const pastedPath = path.join(tmpRoot, "pasted-review.txt");
    fs.writeFileSync(pastedPath, "PASTED BODY");

    await service.sendMessage({
      sessionId: session.id,
      text: `${block}\n\nUSER TYPED`,
      attachments: [{ path: pastedPath, type: "file", intent: "user_prompt" }],
    });
    await vi.waitFor(() => {
      expect(send.mock.calls.some((call) => String(call[0]).includes("PASTED BODY"))).toBe(true);
    });

    const prompt = send.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes("PASTED BODY"))!;
    const blockIndex = prompt.indexOf("<ade-review>");
    const pastedIndex = prompt.indexOf("PASTED BODY");
    const typedIndex = prompt.indexOf("USER TYPED");
    expect(blockIndex).toBeGreaterThanOrEqual(0);
    expect(pastedIndex).toBeGreaterThan(blockIndex);
    expect(typedIndex).toBeGreaterThan(pastedIndex);
    expect(prompt).toContain(path.basename(pastedPath));
    expect(prompt.match(/copy and paste/gi)).toHaveLength(1);
    const userMessage = events.find((entry): entry is AgentChatEventEnvelope & {
      event: Extract<AgentChatEventEnvelope["event"], { type: "user_message" }>;
    } =>
      entry.event.type === "user_message" && Boolean(entry.event.attachments?.some((attachment) => attachment.path === pastedPath)),
    );
    expect(userMessage?.event).toMatchObject({ displayText: "USER TYPED" });
    expect(userMessage?.event.attachments?.map((attachment) => attachment.path)).toContain(pastedPath);
    service.forceDisposeAll();
  });
});

function createServiceWithClaudeResponse() {
  const { send } = installClaudeResponseFixture({
    sdkSessionId: "sdk-review-paste",
    responseText: "ok",
  });
  const events: AgentChatEventEnvelope[] = [];
  const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
  return { service, send, events };
}

// The app shows a message at Enter and swaps it for its row by this id: a row
// with another message's id, or none, shows the message twice or loses it.
describe("a steer that carries its client's send id", () => {
  it("is written once under its id, never under another steer's, and can go again after a full queue", async () => {
    const { service, session, events, activeTurn, finishActiveTurn } = await startHeldClaudeTurn();
    const sendIdsOf = (steerId: string) => events.flatMap(({ event }) => (
      event.type === "user_message" && event.steerId === steerId ? [event.clientSendId] : []
    ));
    const steer = (text: string, clientSendId?: string) => (
      service.steer({ sessionId: session.id, text, ...(clientSendId ? { clientSendId } : {}) })
    );

    const mine = await steer("Then the footer.", "send-1");
    const unnamed = await steer("From an older client.");
    // The answer was lost and the app sends it again.
    const repeat = await steer("Then the footer.", "send-1");
    expect(mine.queued).toBe(true);
    expect(repeat.steerId).toBe(mine.steerId);
    expect(sendIdsOf(mine.steerId)).toEqual(["send-1"]);
    expect(sendIdsOf(unnamed.steerId)).toEqual([undefined]);
    // A shared lane's guest can read that id. With it they get no hold of the owner's queued message.
    const guest = await service.steerUserMessage(
      { sessionId: session.id, text: "Then the footer.", clientSendId: "send-1" },
      { author: { kind: "guest", userId: "guest-1", name: null } },
    );
    expect(guest.queued).toBe(true);
    expect(guest.steerId).not.toBe(mine.steerId);

    for (let i = 0; i < 7; i += 1) await steer(`filler ${i}`);
    expect(await steer("One too many.", "send-2")).toMatchObject({ queued: false, reason: "queue_full" });
    await service.cancelSteer({ sessionId: session.id, steerId: unnamed.steerId });
    const retried = await steer("One too many.", "send-2");
    expect(retried.queued).toBe(true);
    expect(sendIdsOf(retried.steerId)).toEqual(["send-2"]);

    finishActiveTurn();
    await activeTurn;
    service.forceDisposeAll();
  });
});
