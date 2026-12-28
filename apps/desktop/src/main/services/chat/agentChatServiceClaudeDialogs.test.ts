import {
  claudeSdkCreateSessionCompat,
  createService,
  installClaudeResponseFixture,
  waitForEvent,
  type AgentChatEventEnvelope,
} from "./agentChatService.testHarness";
import { describe, expect, it, vi } from "vitest";
import type { AgentChatRespondToInputArgs } from "../../../shared/types/chat";
import { QUESTION_SKIPPED_FOR_REPLY_ANSWER } from "../../../shared/pendingInputAnswers";

describe("Claude resume_return dialog and MCP elicitations", () => {
  type ClaudeOptionsWithDialogs = {
    onUserDialog?: (
      request: { dialogKind: string; payload: Record<string, unknown>; toolUseID?: string },
      options: { signal: AbortSignal; requestId: string },
    ) => Promise<{ behavior: "completed"; result: unknown } | { behavior: "cancelled" } | null>;
    supportedDialogKinds?: string[];
    onElicitation?: (
      request: Record<string, unknown>,
      options: { signal: AbortSignal; requestId: string },
    ) => Promise<{ action: string; content?: Record<string, unknown> } | null>;
  };

  const capturedClaudeOptions = (): ClaudeOptionsWithDialogs | undefined =>
    vi.mocked(claudeSdkCreateSessionCompat).mock.calls[0]?.[0] as ClaudeOptionsWithDialogs | undefined;

  const startClaudeChat = async (
    events: AgentChatEventEnvelope[],
    overrides: Record<string, unknown> = {},
    sessionArgs: Record<string, unknown> = {},
  ) => {
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      ...overrides,
    });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "sonnet",
      ...sessionArgs,
    });
    await vi.waitFor(() => {
      expect(claudeSdkCreateSessionCompat).toHaveBeenCalled();
    });
    return { service, session };
  };

  const openResumeDialog = async () => {
    const events: AgentChatEventEnvelope[] = [];
    const markDismissed = vi.fn();
    const { service, session } = await startClaudeChat(events, {
      claudeResumeDialogPreference: { isDismissed: () => false, markDismissed },
    });
    const controller = new AbortController();
    const answered = capturedClaudeOptions()!.onUserDialog!(
      { dialogKind: "resume_return", payload: { sessionAgeMinutes: 145, estimatedTokens: 275_123 }, toolUseID: "tool-resume" },
      { signal: controller.signal, requestId: "req-resume" },
    );
    const card = await waitForEvent(
      events,
      (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
      } => event.event.type === "approval_request" && String(event.event.itemId).startsWith("claude-resume-return:"),
    );
    const target = { sessionId: session.id, itemId: String(card.event.itemId) };
    return { service, events, markDismissed, controller, answered, card, target };
  };

  type ResumeReply = Pick<AgentChatRespondToInputArgs, "answers" | "responseText">;
  const validReplies: Array<{ reply: ResumeReply; expected: string }> = [
    { reply: { answers: { resume_decision: "Compact and continue" } }, expected: "compact" },
    { reply: { answers: { resume_decision: "Keep full history" } }, expected: "continue" },
    { reply: { responseText: " compact " }, expected: "compact" },
    { reply: { answers: {}, responseText: "KEEP FULL HISTORY" }, expected: "continue" },
  ];
  it.each(validReplies)("maps explicit resume reply %# to $expected", async ({ reply, expected }) => {
    const { service, target, answered, card, markDismissed } = await openResumeDialog();
    expect((card.event as { detail?: { request?: any } }).detail?.request.description)
      .toBe("This session is 2h 25m old and uses 275,123 tokens. Compact it before continuing?");
    await service.respondToInput({ ...target, decision: "accept", ...reply });
    await expect(answered).resolves.toEqual({ behavior: "completed", result: expected });
    expect(markDismissed).not.toHaveBeenCalled();
  });

  it("keeps the same resume card open until an unambiguous reply and remembers never only once", async () => {
    const { service, target, events, answered, markDismissed } = await openResumeDialog();
    const receipts = () => events.filter(({ event }) => event.type === "pending_input_resolved" && event.itemId === target.itemId);
    const pick = (resume_decision: string | string[], responseText?: string) => ({ answers: { resume_decision }, responseText });
    const attempts: ResumeReply[] = [
      {}, { answers: {} }, { answers: { other: "never" }, responseText: "never" },
      pick("  ", "continue"), pick(QUESTION_SKIPPED_FOR_REPLY_ANSWER), pick(QUESTION_SKIPPED_FOR_REPLY_ANSWER, "compact"),
      pick([]), pick(["continue", "continue"]), pick(false as unknown as string),
      pick(["compact", "never"]), pick(["private-note", "compact"]), pick(["never", "private-note"]),
      pick("private-answer"), { responseText: "private-text" }, pick("compact", "never"), pick("never", "private-note"),
    ];
    for (const reply of attempts) {
      await expect(service.respondToInput({ ...target, decision: "accept", ...reply })).rejects.toMatchObject({
        adeExpected: "user", message: "Choose Compact and continue, Keep full history, or Don't ask again.",
      });
      expect(service.listPendingInputs(target).requests.map((entry) => entry.itemId)).toContain(target.itemId);
      expect(receipts()).toHaveLength(0);
      expect(markDismissed).not.toHaveBeenCalled();
    }
    await service.respondToInput({ ...target, decision: "accept", ...pick(["never"], "Don't ask again") });
    await expect(answered).resolves.toEqual({ behavior: "completed", result: "never" });
    expect(receipts()).toHaveLength(1);
    expect(markDismissed).toHaveBeenCalledTimes(1);
    expect(service.listPendingInputs(target).requests).toHaveLength(0);
  });

  it.each(["decline", "cancel", "abort", "shutdown"] as const)("cancels a resume dialog on %s without choosing", async (action) => {
    const { service, controller, target, answered, markDismissed } = await openResumeDialog();
    if (action === "abort") controller.abort();
    else if (action === "shutdown") service.forceDisposeAll();
    else await service.respondToInput({ ...target, decision: action, answers: { resume_decision: "never" } });
    await expect(answered).resolves.toEqual({ behavior: "cancelled" });
    expect(markDismissed).not.toHaveBeenCalled();
  });

  it("cancels an unattended resume dialog without waiting for a person", async () => {
    const result = vi.fn();
    installClaudeResponseFixture({
      sdkSessionId: "resume-auto",
      responseText: async () => {
        result(await capturedClaudeOptions()!.onUserDialog!(
          { dialogKind: "resume_return", payload: {} },
          { signal: new AbortController().signal, requestId: "unattended" },
        ));
        return "Done.";
      },
    });
    const { service, session } = await startClaudeChat([]);
    await service.runSessionTurn({
      sessionId: session.id, text: "Continue the task.",
      metadata: { automationRun: { automationId: "rule-1", runId: "run-1", name: "Rule" } },
    });
    expect(result).toHaveBeenCalledWith({ behavior: "cancelled" });
    expect(service.listPendingInputs({ sessionId: session.id }).requests).toHaveLength(0);
  });

  it("cancels an unrecognized dialog kind without drawing a card", async () => {
    const events: AgentChatEventEnvelope[] = [];
    await startClaudeChat(events);
    const onUserDialog = capturedClaudeOptions()?.onUserDialog;
    const controller = new AbortController();
    await expect(onUserDialog!(
      { dialogKind: "refusal_fallback_prompt", payload: {} },
      { signal: controller.signal, requestId: "req-unknown" },
    )).resolves.toEqual({ behavior: "cancelled" });
    expect(events.some((entry) => entry.event.type === "approval_request")).toBe(false);
  });

  // A form asks for something only the person has, so full-auto never fills
  // it in. The server's own choices are the card's options, and the picked
  // value is what goes back: "Always allow for this file" is the server's
  // own persistent grant, not a one-time allow.
  it("waits for the person in a full-auto chat and sends the server's own persistent choice", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service, session } = await startClaudeChat(events, {}, { claudePermissionMode: "bypassPermissions" });
    const answered = capturedClaudeOptions()!.onElicitation!(
      {
        serverName: "sheets",
        message: "You are about to update Sheet1!A5.",
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["approval_choice"],
          properties: {
            approval_choice: {
              type: "string",
              title: "Allow update_values for this file?",
              enum: ["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "DENY_ONCE"],
              enumNames: ["Allow once", "Always allow for this file", "Don't allow"],
              default: "ALLOW_ONCE",
            },
          },
        },
      },
      { signal: new AbortController().signal, requestId: "req-sheets" },
    );
    const card = await waitForEvent(
      events,
      (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
      } => event.event.type === "approval_request" && String(event.event.itemId).startsWith("mcp-elicitation:sheets:"),
    );
    const request = (card.event as { detail?: { request?: any } }).detail?.request;
    expect(request.questions[0].options.map((option: { label: string }) => option.label))
      .toEqual(["Allow once", "Always allow for this file", "Don't allow"]);
    // Not answered for the person, not even with the schema's default.
    expect(events.some((entry) => entry.event.type === "pending_input_resolved")).toBe(false);

    const itemId = String(card.event.itemId);
    for (const reply of [
      {}, { responseText: "ALLOW_ONCE" }, { answers: { approval_choice: "Allow once" } },
      { answers: { approval_choice: ["ALLOW_ONCE", "a note"] } },
      { answers: { approval_choice: "ALLOW_ONCE" }, responseText: "another note" },
    ]) {
      await expect(service.respondToInput({ sessionId: session.id, itemId, decision: "accept", ...reply }))
        .rejects.toMatchObject({ adeExpected: "user" });
      expect(service.listPendingInputs({ sessionId: session.id }).requests.map((entry) => entry.itemId)).toContain(itemId);
      expect(events.some((entry) => entry.event.type === "pending_input_resolved")).toBe(false);
    }
    await service.respondToInput({
      sessionId: session.id,
      itemId,
      decision: "accept",
      answers: { approval_choice: "ALLOW_RESOURCE_ALWAYS" },
    });
    await expect(answered).resolves.toEqual({ action: "accept", content: { approval_choice: "ALLOW_RESOURCE_ALWAYS" } });
  });

  it("accepts text-only replies to a lone freeform MCP field after strict conversion", async () => {
    const { service, session } = await startClaudeChat([]);
    const ask = capturedClaudeOptions()!.onElicitation!;
    for (const [requestId, property, invalid, valid, expected] of [
      ["count", { type: "integer" }, "2px", "0", 0],
      ["rate", { type: "number" }, "0x10", "1.5e1", 15],
      ["record", { type: "object" }, "[]", '{"count":2}', { count: 2 }],
      ["list", { type: "array", items: { type: "integer" } }, '[1,"2px"]', "[0,2]", [0, 2]],
      ["single", { type: "array", items: { type: "integer" } }, "1.5", "2", [2]],
    ] as const) {
      const answered = ask({
        mode: "form", serverName: "forms",
        requestedSchema: { type: "object", required: ["field"], properties: { field: property } },
      }, { signal: new AbortController().signal, requestId });
      const itemId = `mcp-elicitation:forms:${requestId}`;
      const submit = (responseText: string) => service.respondToInput({ sessionId: session.id, itemId, decision: "accept", responseText });
      await vi.waitFor(() => expect(service.listPendingInputs({ sessionId: session.id }).requests.map((entry) => entry.itemId)).toContain(itemId));
      await expect(submit(invalid)).rejects.toMatchObject({ adeExpected: "user" });
      await submit(valid);
      await expect(answered).resolves.toEqual({ action: "accept", content: { field: expected } });
    }
  });

  it("leaves Claude links, free text, declines and cancellation independent of required choices", async () => {
    const { service, session } = await startClaudeChat([]);
    const ask = capturedClaudeOptions()!.onElicitation!;
    for (const requestId of ["url", "text", "decline", "cancel"] as const) {
      const mode = requestId === "url" ? "url" : "form";
      const answered = ask({
        mode, serverName: "forms", url: mode === "url" ? "https://example.invalid/" : undefined,
        requestedSchema: { type: "object", required: ["field"], properties: { field: { type: requestId === "text" ? "string" : "boolean" } } },
      }, { signal: new AbortController().signal, requestId });
      const itemId = `mcp-elicitation:forms:${requestId}`;
      await vi.waitFor(() => expect(service.listPendingInputs({ sessionId: session.id }).requests.map((entry) => entry.itemId)).toContain(itemId));
      const decision = requestId === "decline" || requestId === "cancel" ? requestId : "accept";
      if (mode === "form" && requestId !== "text") {
        await expect(service.respondToInput({ sessionId: session.id, itemId, decision: "accept", responseText: "false" }))
          .rejects.toMatchObject({ adeExpected: "user" });
      }
      await service.respondToInput({ sessionId: session.id, itemId, decision, responseText: requestId === "text" ? " a reply " : null });
      await expect(answered).resolves.toEqual(requestId === "text" ? { action: "accept", content: { field: " a reply " } } : { action: decision });
    }
  });

});
