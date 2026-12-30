import { createService, mockState, type AgentChatEventEnvelope } from "./agentChatService.testHarness";
import { expect, it, vi } from "vitest";
import { buildAnswers, loneTypedReplyAnswers } from "../../../shared/pendingInputAnswers";
import { resolvePendingInputResponse, type PendingInputResponseFlags } from "../../../shared/pendingInputCommand";
import { getOpenCodeRuntimeDiagnostics, releaseUnusedOpenCodeServers, shutdownOpenCodeServers } from "../opencode/openCodeServer";
import type { OpenCodeFormField } from "../opencode/openCodeForms";

async function startOpenCode() {
  const events: AgentChatEventEnvelope[] = [];
  const { service, logger } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
  const { id: sessionId } = await service.createSession({
    laneId: "lane-1", provider: "opencode", model: "", modelId: "opencode/openai/gpt-5.4",
  });
  await service.sendMessage({ sessionId, text: "hello" }, { awaitDispatch: true });
  await vi.waitFor(() => expect(events.some((entry) => entry.event.type === "done")).toBe(true));
  const { client, publish } = mockState.openCodeServer!;
  const sessionID = (await client.session.create.mock.results[0]!.value).id;
  return { events, service, logger, sessionId, client, publish, sessionID };
}

it("honors typed OpenCode refusals without turning notes into lasting permission", async () => {
  const { events, service, sessionId, client, publish, sessionID } = await startOpenCode();
  for (const [itemId, responseText, expected] of [
    ["refuse", "reject", "reject"],
    ["override-pick", "reject", "reject"],
    ["typed-allow", "always", "once"],
    ["note", "looks good", "once"],
  ] as const) {
    // The same command must still prompt after every reply.
    publish({ type: "permission.asked", data: {
      id: itemId, sessionID, action: "shell", resources: ["npm run build"], save: ["npm run build"],
    } });
    await vi.waitFor(() => expect(service.listPendingInputs({ sessionId }).requests.map((r) => r.itemId)).toEqual([itemId]));
    await service.respondToInput({
      sessionId, itemId, decision: "accept", responseText,
      ...(itemId === "override-pick" ? { answers: { decision: "always" } } : {}),
    });
    expect(client.permission.reply).toHaveBeenLastCalledWith(expect.objectContaining({ requestID: itemId, decision: expected }));
    expect(events.flatMap(({ event }) => event.type === "pending_input_resolved" && event.itemId === itemId ? [event.resolution] : []))
      .toEqual([expected === "reject" ? "declined" : "accepted"]);
  }
});

async function ask(fields: OpenCodeFormField[]) {
  const { events, service, logger, sessionId, client, publish, sessionID } = await startOpenCode();
  publish({ type: "form.created", data: { form: { id: "private-form", sessionID, fields } } });
  const pending = () => service.listPendingInputs({ sessionId }).requests;
  await vi.waitFor(() => expect(pending()).toHaveLength(1));
  const card = pending()[0]!;
  const itemId = card.itemId ?? card.requestId;
  const questions = card.questions!;
  const cli = (flags: Omit<PendingInputResponseFlags, "sessionId">) =>
    service.respondToInput({ sessionId, ...resolvePendingInputResponse(pending(), true, { sessionId, ...flags }) });
  const respond = (answers?: Record<string, string | string[]>, responseText?: string | null) =>
    service.respondToInput({ sessionId, itemId, decision: "accept", answers, responseText });
  const resolved = () => events.filter((entry) => entry.event.type === "pending_input_resolved");
  return { form: client.session.form, pending, questions, cli, respond, resolved, logger };
}

const text = { key: "text", type: "string" } as const;
const flag = { key: "flag", type: "boolean", required: true, default: true } as const;
const options = [{ label: "First", value: "first" }, { label: "Second", value: "second" }];

it("keeps an unanswered OpenCode boolean open through Send note and CLI text until an explicit No", async () => {
  const { form, pending, questions, cli, respond, resolved } = await ask([text, flag]);
  for (const attempt of [
    () => respond(buildAnswers(questions, {}, { text: "a note" })),
    () => respond(loneTypedReplyAnswers(questions, "text", "a note"), null),
    () => respond({ flag: [loneTypedReplyAnswers(questions, "text", "a note").flag!, "true"] }),
    () => respond({ flag: "not a pick" }),
    () => cli({ text: "a note" }),
    () => cli({ answers: ["1=a note"] }),
  ]) {
    await expect(attempt()).rejects.toMatchObject({ adeExpected: "user" });
    expect(pending()).toHaveLength(1);
    expect(resolved()).toHaveLength(0);
  }
  expect(form.reply).not.toHaveBeenCalled();
  expect(form.cancel).not.toHaveBeenCalled();
  await cli({ answers: ["2=No"], text: "a note" });
  expect(form.reply).toHaveBeenCalledTimes(1);
  expect(form.reply).toHaveBeenCalledWith(expect.objectContaining({ answer: { flag: false } }));
  expect(resolved()).toHaveLength(1);
  expect(pending()).toHaveLength(0);
});

it("requires keyed boolean picks even for a lone question and preserves an explicit Yes with a note", async () => {
  const { form, respond, questions } = await ask([flag]);
  await expect(respond(undefined, "true")).rejects.toMatchObject({ adeExpected: "user" });
  await respond(buildAnswers(questions, { flag: ["true"] }, { flag: "note" }));
  expect(form.reply).toHaveBeenCalledTimes(1);
  expect(form.reply).toHaveBeenCalledWith(expect.objectContaining({ answer: { flag: true } }));
});

it("refuses blank, skipped or unrelated required choices privately and delivers a keyed retry once", async () => {
  const { form, respond, questions, logger } = await ask([
    { type: "string", key: "private-choice", required: true, custom: false, default: "first", options },
    { type: "multiselect", key: "many", required: true, options },
    { type: "string", key: "custom", custom: true, options },
  ]);
  const attempts: Array<Parameters<typeof respond>[0]> = [
    undefined, { "private-choice": "  " }, { "private-choice": "first", many: [] },
    loneTypedReplyAnswers(questions, "custom", "private-note"),
  ];
  for (const answers of attempts) {
    await expect(respond(answers, "private-note")).rejects.toMatchObject({
      adeExpected: "user", message: "Choose an answer for each required question, then try again.",
    });
  }
  expect(form.reply).not.toHaveBeenCalled();
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("private-");
  await respond({ "private-choice": "first", many: ["second", "first"], custom: "keyed answer" }, "unrelated note");
  expect(form.reply).toHaveBeenCalledTimes(1);
  expect(form.reply).toHaveBeenCalledWith(expect.objectContaining({
    answer: { "private-choice": "first", many: ["second", "first"], custom: "keyed answer" },
  }));
});

it("omits skipped optional, conditional and hidden fields without blocking a typed answer", async () => {
  const { form, respond, questions } = await ask([
    text, { ...flag, required: false }, { ...flag, key: "hidden", hidden: true },
    { type: "multiselect", key: "skipped", options },
    { ...flag, key: "conditional", when: [{ key: "text", op: "eq", value: "other" }] },
  ]);
  await expect(respond({ flag: "private-note" })).rejects.toMatchObject({ adeExpected: "user" });
  expect(form.reply).not.toHaveBeenCalled();
  await respond(loneTypedReplyAnswers(questions, "text", "a note"), null);
  expect(form.reply).toHaveBeenCalledWith(expect.objectContaining({ answer: { text: "a note" } }));
});

it("preserves a single custom question's unkeyed freeform reply", async () => {
  const { form, respond } = await ask([
    { ...flag, hidden: true }, { key: "external", type: "external", url: "https://example.invalid/" },
    { type: "string", key: "custom", required: true, custom: true, options },
  ]);
  await expect(respond({ unrelated: "note" }, "not an answer")).rejects.toMatchObject({ adeExpected: "user" });
  await respond(undefined, "free answer");
  expect(form.reply).toHaveBeenCalledTimes(1);
  expect(form.reply).toHaveBeenCalledWith(expect.objectContaining({ answer: { custom: "free answer" } }));
});

it("does not turn unkeyed text into multiple optional answers", async () => {
  const { form, respond } = await ask([text, { ...flag, required: false }, { ...text, key: "another" }]);
  await respond(undefined, "a note");
  expect(form.reply).toHaveBeenCalledWith(expect.objectContaining({ answer: {} }));
});

it("keeps prototype keys, zero and false on the wire without overwriting answers from a duplicate branch", async () => {
  const { form, respond } = await ask([
    { ...flag, key: "__proto__" }, { key: "constructor", type: "integer" },
    { ...flag, key: "toString", hidden: true }, { key: "toString", type: "string", required: true, options },
    { ...flag, key: "toString", when: [{ key: "constructor", op: "eq", value: 1 }] },
    { ...flag, key: "extra", when: [{ key: "constructor", op: "eq", value: 0 }] },
  ]);
  await expect(respond({})).rejects.toMatchObject({ adeExpected: "user" });
  await respond({ ["__proto__"]: "false", constructor: "0", toString: "second", extra: "true" });
  expect(form.reply).toHaveBeenCalledTimes(1);
  expect(JSON.parse(JSON.stringify(form.reply.mock.calls[0][0].answer)))
    .toEqual({ ["__proto__"]: false, constructor: 0, toString: "second", extra: true });
});

it("keeps provider dismissal failures private and retryable without requiring a choice", async () => {
  const { form, pending, cli, logger } = await ask([flag]);
  form.cancel.mockRejectedValueOnce(new Error("private-provider"));
  const failure = await cli({ decision: "decline" }).catch((error) => error);
  expect(failure).toEqual(new Error("OpenCode couldn’t dismiss this question. Try again."));
  expect(failure).not.toHaveProperty("adeExpected");
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("private-");
  expect(pending()).toHaveLength(1);
  form.cancel.mockRejectedValueOnce(new Error("private-detached"));
  await cli({ decision: "cancel" });
  await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith("agent_chat.opencode_question_failed", {
    operation: "question", reason: "other",
  }));
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("private-");
  expect(form.cancel).toHaveBeenCalledTimes(3);
  expect(form.reply).not.toHaveBeenCalled();
  expect(pending()).toHaveLength(0);
});

it("keeps a resumed OpenCode helper alive across a stale snapshot and ignores another chat's events", async () => {
  shutdownOpenCodeServers();
  const events: AgentChatEventEnvelope[] = [];
  const { service } = createService({ onEvent: (entry: AgentChatEventEnvelope) => events.push(entry) });
  try {
    const { id: sessionId } = await service.createSession({
      laneId: "lane-1", provider: "opencode", model: "", modelId: "opencode/openai/gpt-5.4",
    });
    const send = async (text: string) => {
      const from = events.length;
      await service.sendMessage({ sessionId, text }, { awaitDispatch: true });
      await vi.waitFor(() => expect(events.slice(from).some(({ event }) => event.type === "done")).toBe(true));
    };
    await send("Review");
    const { client, publish } = mockState.openCodeServer!;
    const parentID = (await client.session.create.mock.results[0]!.value).id;
    const child = await client.session.create({ parentID, title: "Review PR" });
    const nested = await client.session.create({ parentID: child.id, title: "Nested review" });
    const other = await client.session.create({ parentID: "other-parent" });
    const execution = (sessionID: string, phase: "started" | "succeeded") =>
      publish({ type: `session.execution.${phase}`, data: { sessionID } });
    publish({ type: "session.created", data: { sessionID: child.id, parentID } });
    execution(child.id, "succeeded");
    await vi.waitFor(() => expect(events.some(({ event }) => event.type === "subagent_result")).toBe(true));
    // Replace the runtime while retaining the provider's sessions.
    await service.restartSession({ sessionId });
    events.length = 0;
    // A transient list failure must retry before the follow-up can run.
    let retryReady!: () => void;
    let releaseRetry!: () => void;
    const retryStarted = new Promise<void>((resolve) => { retryReady = resolve; });
    const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
    client.session.list.mockRejectedValueOnce(new Error("Transient list failure"))
      .mockImplementationOnce(async (query: unknown) => {
        retryReady();
        await retryGate;
        // Both one-shot overrides are consumed. Delegate to the provider fixture.
        return client.session.list(query);
      });
    let resolveSnapshot!: (value: Record<string, unknown>) => void;
    client.session.active.mockImplementationOnce(() => new Promise<Record<string, unknown>>((resolve) => {
      resolveSnapshot = resolve;
    }));
    client.rpc = { call: vi.fn(async () => ({ output: null })) };
    client.session.prompt.mockImplementationOnce(async ({ sessionID }: { sessionID: string }) => {
      execution(sessionID, "started");
      for (const [id, target] of [["followup", child.id], ["foreign", other.id]]) {
        publish({ type: "session.tool.input.started", data: { sessionID, id, name: "subagent" } });
        publish({ type: "session.tool.called", data: { sessionID, id, input: { sessionID: target } } });
        execution(target, "started");
        publish({ type: "permission.asked", data: {
          id, sessionID: target, action: "shell", resources: ["npm test"], save: [],
        } });
      }
      execution(sessionID, "succeeded");
      return { id: "followup-message" };
    });
    const sentBeforeRetry = client.session.prompt.mock.calls.length;
    const followup = send("Check the changes");
    await retryStarted;
    expect(client.session.prompt.mock.calls).toHaveLength(sentBeforeRetry);
    releaseRetry();
    await followup;
    const parentEnd = events.find(({ event }) => event.type === "done")?.event;
    const turnId = parentEnd?.type === "done" ? parentEnd.turnId : undefined;
    expect(events.filter(({ event }) => event.type === "subagent_started")).toMatchObject([
      { event: { resumed: true, taskId: child.id, parentToolUseId: "followup", turnId } },
    ]);
    expect(service.listPendingInputs({ sessionId }).requests.map((req) => req.itemId)).toEqual(["followup"]);

    // A nested child already running on reopen ends before active() returns.
    // No parent turn owns it and the stale snapshot must not restart it.
    execution(nested.id, "succeeded");
    execution(nested.id, "succeeded");
    const nestedResults = () => events.filter(({ event }) =>
      event.type === "subagent_result" && event.taskId === nested.id);
    await vi.waitFor(() => expect(nestedResults()).toHaveLength(1));
    expect(nestedResults()[0]?.event).toMatchObject({ status: "completed", turnId: undefined });

    // The old snapshot was taken before the prompt resumed this helper.
    const before = client.permission.request.list.mock.calls.length;
    resolveSnapshot({ [nested.id]: { type: "running" } });
    await vi.waitFor(() => expect(client.permission.request.list.mock.calls.length).toBeGreaterThan(before));
    await service.respondToInput({ sessionId, itemId: "followup", decision: "accept" });
    expect(service.listPendingInputs({ sessionId }).requests).toEqual([]);
    expect(events.filter(({ event }) => event.type === "subagent_result")).toEqual(nestedResults());
    expect(events.filter(({ event }) => event.type === "subagent_started")).toHaveLength(1);
    expect(service.releaseUnattendedRuntimes(0).kept).toBe(1);

    const prompts = client.session.prompt.mock.calls.length;
    publish({ type: "session.step.ended", data: {
      sessionID: child.id, assistantMessageID: "review", cost: 0.05, tokens: { input: 80, output: 20 },
    } });
    execution(child.id, "succeeded");
    // OpenCode starts the next parent turn itself.
    execution(parentID, "started");
    execution(parentID, "succeeded");
    await vi.waitFor(() => expect(events.filter(({ event }) => event.type === "done")).toHaveLength(2));
    expect(events.filter(({ event }) => event.type === "subagent_result")).toMatchObject([
      { event: { taskId: nested.id, status: "completed" } },
      { event: { taskId: child.id, status: "completed", turnId } },
    ]);
    expect(events.filter(({ event }) => event.type === "done").at(-1)?.event).toMatchObject({ costUsd: 0.05 });
    expect(client.session.prompt.mock.calls).toHaveLength(prompts);
    expect(service.releaseUnattendedRuntimes(0).kept).toBe(0);
  } finally {
    service.forceDisposeAll();
    shutdownOpenCodeServers();
  }
});

it("keeps the server through the last helper transcript page when a chat restarts", async () => {
  shutdownOpenCodeServers();
  const { service, sessionId, client } = await startOpenCode();
  try {
    const page = (id: string, next?: string) => ({
      data: [{ id, type: "user", text: id, time: { created: 1 } }], cursor: { next },
    });
    client.message.list.mockImplementationOnce(async () => {
      await service.restartSession({ sessionId });
      releaseUnusedOpenCodeServers();
      return page("first", "next");
    }).mockImplementationOnce(async () => {
      expect(getOpenCodeRuntimeDiagnostics().servers).toHaveLength(1);
      return page("second");
    });
    const rows = await service.getSubagentTranscript({ sessionId, agentId: "ses_child" });
    expect(rows?.map((row) => row.text)).toEqual(["first", "second"]);
    releaseUnusedOpenCodeServers();
    expect(getOpenCodeRuntimeDiagnostics().servers).toHaveLength(0);
  } finally {
    service.forceDisposeAll();
    shutdownOpenCodeServers();
  }
});

it("cancels in-flight OpenCode transcript reads without hiding a transport failure", async () => {
  shutdownOpenCodeServers();
  const { service, sessionId, client } = await startOpenCode();
  try {
    const args = { sessionId, agentId: "ses_child" };
    const read = (cancelled: boolean) => {
      const controller = new AbortController();
      client.message.list.mockImplementationOnce(async (_input: unknown, options: { signal: AbortSignal }) => {
        controller.abort();
        if (cancelled) options.signal.throwIfAborted();
        throw new Error("fetch failed");
      });
      return service.getSubagentTranscript(args, controller.signal);
    };
    await expect(read(true)).resolves.toEqual([]);
    await expect(read(false)).rejects.toThrow(/fetch failed/);
  } finally {
    service.forceDisposeAll();
    shutdownOpenCodeServers();
  }
});
