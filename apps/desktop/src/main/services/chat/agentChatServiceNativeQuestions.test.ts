import type * as DroidSdk from "@factory/droid-sdk/node";
import { expect, it, vi } from "vitest";
import { QUESTION_SKIPPED_FOR_REPLY_ANSWER as skipped } from "../../../shared/pendingInputAnswers";
import { createService, mockState, waitFor, type AgentChatEventEnvelope } from "./agentChatService.testHarness";
import { summarizeDroidAskUser } from "./droidSdkAskUser";

// Go through requestChatInput: it normalizes a standalone reply into the
// question's answers even when the person sent no choice at all.
it.each<[Record<string, string | string[]> | undefined, string | null, string, boolean]>([
  [undefined, "SQLite", "SQLite", true],
  [{}, "SQLite", "SQLite", true],
  [{ "copilot-user-input": [] }, "SQLite", "SQLite", true],
  [{ "copilot-user-input": "SQLite" }, null, "SQLite", false],
  [{ "copilot-user-input": "SQLite" }, "SQLite", "SQLite\nNote: SQLite", true],
  [{ "copilot-user-input": [skipped, "SQLite"] }, null, "SQLite", false],
])("reports Copilot freeform provenance for answers %j and text %s", async (answers, responseText, answer, wasFreeform) => {
  const events: AgentChatEventEnvelope[] = [];
  const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
  const { id: sessionId } = await service.createSession({
    laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto", copilotPermissionMode: "ask",
  });
  await service.sendMessage({ sessionId, text: "Ask me." });
  await waitFor(() => events.some(({ event }) => event.type === "done"));
  const result = mockState.copilotPooled.bridge.onUserInputRequest(sessionId, "ask", {
    question: "Which database?", choices: ["Postgres", "SQLite"],
  });
  const card = () => service.listPendingInputs({ sessionId }).requests[0];
  await waitFor(() => Boolean(card()));
  await service.respondToInput({
    sessionId, itemId: card()!.requestId, decision: "accept", responseText, ...(answers ? { answers } : {}),
  });
  await expect(result).resolves.toEqual({ copilotPersonAnswer: true, answer: { answer, wasFreeform } });
});

// Exercise the SDK's request parser and outgoing JSON-RPC response without a CLI.
async function askDroid(
  decision: "accept" | "decline" | "cancel",
  answers?: Record<string, string | string[]>,
  { secondIndex = 8, multiSelect = false, responseText = "only locally" }: {
    secondIndex?: number; multiSelect?: boolean; responseText?: string | null;
  } = {},
) {
  const sdk = await vi.importActual<typeof DroidSdk>("@factory/droid-sdk/node");
  let receive!: (message: DroidSdk.JsonRpcMessage) => void;
  const sent: DroidSdk.JsonRpcMessage[] = [];
  const client = new sdk.DroidClient({ transport: {
    isConnected: true,
    onMessage(handler) { receive = handler; },
    onError() {},
    async close() {},
    async send(message) { sent.push(message); },
  } });
  let finishTurn!: () => void;
  mockState.droidPromptGate = new Promise<void>((resolve) => { finishTurn = resolve; });
  const { service } = createService();
  const { id: sessionId } = await service.createSession({
    laneId: "lane-1", provider: "droid",
    model: "custom:claude-sonnet-5-thinking-32000", modelId: "droid/custom:claude-sonnet-5-thinking-32000",
  });
  const turn = service.sendMessage({ sessionId, text: "Ask me." }, { awaitDispatch: true });
  try {
    await vi.waitFor(() => expect(mockState.droidPromptCalls.length).toBeGreaterThan(0));
    client.setAskUserHandler(({ params }) => mockState.droidPooled.bridge.onAskUserRequest(summarizeDroidAskUser(params)));
    receive({
      type: "request", jsonrpc: "2.0", factoryApiVersion: "1.0.0", id: "ask", method: sdk.DroidClientMethod.ASK_USER,
      params: { toolCallId: "tool", questions: [
        { index: 3, topic: "Storage", question: "Which database?", options: ["Postgres", "SQLite"], multiSelect },
        { index: secondIndex, topic: "Network", question: "Expose it?", options: ["Yes", "No"] },
      ] },
    });
    const card = () => service.listPendingInputs({ sessionId }).requests[0];
    await vi.waitFor(() => expect(card()).toBeDefined());
    const fields = card()!.questions;
    expect(new Set(fields.map(({ id }) => id)).size).toBe(2);
    expect(fields[0]!.multiSelect === true).toBe(multiSelect);
    await service.respondToInput({ sessionId, itemId: card()!.requestId, decision, answers, responseText });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(service.listPendingInputs({ sessionId }).requests).toEqual([]);
    return sent[0];
  } finally {
    finishTurn();
    await turn;
  }
}

it("returns Droid's original question indexes and qualifies just the selected answer", async () => {
  expect(await askDroid("accept", { q_8: ["No"] })).toMatchObject({
    type: "response", id: "ask", result: { cancelled: false, answers: [
      { index: 3, question: "Which database?", answer: "" },
      { index: 8, question: "Expose it?", answer: "No\nNote: only locally" },
    ] },
  });
});

it("sends a lone note once without selecting any Droid defaults", async () => {
  expect(await askDroid("accept")).toMatchObject({
    result: { cancelled: false, answers: [{ index: 3, answer: "only locally" }, { index: 8, answer: "" }] },
  });
});

it.each<[Record<string, string | string[]>, string, string, string]>([
  [{ q_8: skipped }, "yes", "", skipped],
  [{ q_3: [skipped, skipped] }, "yes", skipped, ""],
  [{ q_3: "only locally", q_8: "No" }, "only locally", "only locally", "No\nNote: only locally"],
  [{ q_3: "explain", q_8: skipped }, "explain", "explain", skipped],
  [{ q_3: skipped, q_8: [skipped, "No", skipped] }, "later", skipped, "No\nNote: later"],
  [{ q_3: [skipped, "SQLite"] }, skipped, "SQLite", ""],
])("routes Droid text only to its answered field for %j", async (answers, responseText, first, second) => {
  expect(await askDroid("accept", answers, { responseText })).toMatchObject({
    result: { cancelled: false, answers: [{ index: 3, answer: first }, { index: 8, answer: second }] },
  });
});

it("keeps two fields with the same Droid index independent on the wire", async () => {
  expect(await askDroid("accept", { q_3: ["SQLite"] }, { secondIndex: 3, responseText: "Postgres" })).toMatchObject({
    result: { cancelled: false, answers: [
      { index: 3, question: "Which database?", answer: "SQLite\nNote: Postgres" },
      { index: 3, question: "Expose it?", answer: "" },
    ] },
  });
});

it.each<[boolean, string[], string | null, string]>([
  [false, ["SQLite", "Postgres"], null, "SQLite\nNote: Postgres"],
  [false, ["SQLite", "SQLite"], null, "SQLite\nNote: SQLite"],
  [true, ["SQLite", "Postgres"], null, "SQLite, Postgres"],
  [true, ["SQLite"], "Postgres", "SQLite\nNote: Postgres"],
])("respects Droid multiSelect=%s for %j with note %s", async (multiSelect, picks, responseText, answer) => {
  expect(await askDroid("accept", { q_3: picks }, { multiSelect, responseText })).toMatchObject({
    result: { cancelled: false, answers: [{ index: 3, answer }, { index: 8, answer: "" }] },
  });
});

it.each(["decline", "cancel"] as const)("discards stale Droid answers on %s", async (decision) => {
  expect(await askDroid(decision, { q_8: ["Yes"] })).toMatchObject({
    type: "response", id: "ask", result: { cancelled: true, answers: [] },
  });
});
