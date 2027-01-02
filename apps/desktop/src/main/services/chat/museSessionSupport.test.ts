import { describe, expect, it } from "vitest";
import type { ApprovalChoice, UserInputRequestParams } from "@muse-code/sdk/dist/src/msp.js";
import type { AgentChatControlSubagentArgs } from "../../../shared/types";
import {
  isAgentChatSubagentControlAction,
  museAccessServeArgs,
  museAnswersFor,
  museChoiceForAnswer,
  museSubagentControlRequest,
  parseMuseControlCommand,
  type MuseSubagentItemRef,
} from "./museSessionSupport";

const approveOnce: ApprovalChoice = { choiceId: "approve-once", label: "Allow once", decision: "approved", scope: "once" };
const approveSession: ApprovalChoice = { choiceId: "approve-session", label: "Always allow", decision: "approvedForSession", scope: "session" };
const denyOnce: ApprovalChoice = { choiceId: "deny-once", label: "Deny", decision: "denied", scope: "once" };
const CHOICES = [approveOnce, approveSession, denyOnce];

describe("museChoiceForAnswer", () => {
  it.each([
    ["a note cannot select a session grant", { decision: "accept" as const, responseText: "approve-session" }, "approve-once"],
    ["a typed refusal still wins", { decision: "accept" as const, responseText: "deny-once" }, "deny-once"],
    ["an explicit choice id wins over the generic decision", { decision: "accept" as const, answers: { choice: ["approve-session"] }, responseText: "approve-once" }, "approve-session"],
    ["an accept with a deny pick stays a denial", { decision: "accept" as const, answers: { choice: ["deny-once"] } }, "deny-once"],
    ["a decline never takes an approve pick", { decision: "decline" as const, responseText: "approve-session" }, "deny-once"],
    ["a decline never takes an approve answer", { decision: "decline" as const, answers: { choice: ["approve-once"] } }, "deny-once"],
    ["accept picks the once-scoped approval", { decision: "accept" as const }, "approve-once"],
    ["accept_for_session picks the session-scoped approval", { decision: "accept_for_session" as const }, "approve-session"],
    ["a plain decline picks the once-scoped denial", { decision: "decline" as const }, "deny-once"],
  ])("%s", (_label, answer, expectedChoiceId) => {
    expect(museChoiceForAnswer(CHOICES, answer)?.choiceId).toBe(expectedChoiceId);
  });

  it("never fails open when the host offered no deny choice", () => {
    expect(museChoiceForAnswer([approveOnce], { decision: "decline" })).toBeNull();
  });
});

function questionRequest(): UserInputRequestParams {
  return {
    itemId: "item-1",
    sessionId: "session-1",
    toolCallId: "call-1",
    toolName: "request_user_input",
    turnId: "turn-1",
    userInputId: "input-1",
    viewCursor: "cursor-1",
    questions: [
      { id: "q1", header: "Pick", question: "Which?", selection: { mode: "multiple" }, options: [{ label: "A", description: "ay" }, { label: "B", description: "" }] },
      { id: "q2", header: "Color", question: "Hue?", selection: { mode: "single" }, options: [{ label: "Red" }, { label: "Blue" }] },
    ],
  };
}

describe("museAccessServeArgs", () => {
  // Muse holds only shell commands for approval, so Plan and Read-only are safe
  // only while its file and shell tools are off.
  it("leaves Plan and Read-only no tool that writes", () => {
    expect(museAccessServeArgs("denyUnmatched")).toEqual(["--disable-write", "--disable-shell"]);
    expect(museAccessServeArgs("denyUnmatched", { forUserCommand: true })).toEqual(["--disable-write"]);
    expect(museAccessServeArgs("promptUnmatched")).toEqual([]);
  });
});

describe("museAnswersFor", () => {
  it("maps picked labels to selections and anything else to free text per question", () => {
    const answers = museAnswersFor(
      questionRequest(),
      { q1: ["A", "custom note"], q2: ["Green"] },
      null,
    );

    expect(answers).toEqual([
      { questionId: "q1", selectedLabels: ["A"], note: "custom note" },
      { questionId: "q2", freeText: "Green" },
    ]);
    expect(museAnswersFor(questionRequest(), { q1: ["A"] }, "only locally")).toEqual([
      { questionId: "q1", selectedLabels: ["A"], note: "only locally" },
      { questionId: "q2", freeText: "" },
    ]);
    expect(museAnswersFor(questionRequest(), { q2: ["Red", "if available"] }, "if available")).toEqual([
      { questionId: "q1", freeText: "" },
      { questionId: "q2", selectedLabel: "Red", note: "if available" },
    ]);
  });

  it.each(["Red", "Blue"])("keeps %s as a Muse single-select note in either input form", (note) => {
    const answer = { questionId: "q2", selectedLabel: "Red", note };
    expect(museAnswersFor(questionRequest(), { q2: ["Red", note] }, null)[1]).toEqual(answer);
    expect(museAnswersFor(questionRequest(), { q2: ["Red"] }, note)[1]).toEqual(answer);
  });

  it("keeps distinct Muse picks without promoting a repeated label or a separate note", () => {
    const request = questionRequest();
    expect(museAnswersFor(request, { q1: ["A", "B", "A"] }, null)[0])
      .toEqual({ questionId: "q1", selectedLabels: ["A", "B"], note: "A" });
    expect(museAnswersFor(request, { q1: ["A"] }, "B")[0])
      .toEqual({ questionId: "q1", selectedLabels: ["A"], note: "B" });
    request.questions[0]!.selection.maxSelections = 1;
    expect(museAnswersFor(request, { q1: ["A", "B"] }, null)[0])
      .toEqual({ questionId: "q1", selectedLabels: ["A"], note: "B" });
  });
});

describe("subagent control allowlist", () => {
  it.each([
    ["interrupt", true],
    ["resume", true],
    ["reopen", true],
    ["close", true],
    ["pause", true],
    ["skip_child", true],
    ["retry_child", true],
    ["mystery", false],
    ["", false],
  ])("%s → %s", (value, allowed) => {
    expect(isAgentChatSubagentControlAction(value)).toBe(allowed);
  });

  const subagent: MuseSubagentItemRef = { kind: "subagent", subagentId: "sub-1", childSessionId: null, workflowRunId: null, running: true, paused: false, children: [] };

  function args(overrides: Partial<AgentChatControlSubagentArgs>): AgentChatControlSubagentArgs {
    return { sessionId: "session-1", taskId: "task-1", action: "interrupt", ...overrides };
  }

  it("refuses an action that is not in the allowlist, never guessing a method", () => {
    expect(museSubagentControlRequest(subagent, args({ action: "mystery" as AgentChatControlSubagentArgs["action"] }), "session-1"))
      .toEqual({ refuse: "Unknown subagent control action: mystery." });
  });

  it("maps the actions Muse can serve and refuses the ones that item cannot", () => {
    expect(museSubagentControlRequest(subagent, args({ action: "interrupt", reason: "stop" }), "session-1"))
      .toEqual({ method: "subagent/interrupt", params: { sessionId: "session-1", subagentId: "sub-1", reason: "stop" } });
    expect(museSubagentControlRequest(subagent, args({ action: "pause" }), "session-1"))
      .toEqual({ refuse: "A Muse subagent cannot pause." });
    expect(museSubagentControlRequest({ ...subagent, subagentId: null }, args({}), "session-1"))
      .toEqual({ refuse: "Muse did not name this subagent." });
  });
});

describe("parseMuseControlCommand", () => {
  it.each([
    ["/compact now", { kind: "compact" }],
    ["/goal ship it", { kind: "goal", arg: "ship it" }],
    ["/recap", { kind: "recap" }],
    ["/tasks stop", { kind: "stopTasks" }],
    ["!ls -la", { kind: "shell", commandText: "ls -la" }],
    ["/skill-shortcut", null],
    ["tell me a story", null],
  ])("%s → %o", (text, expected) => {
    expect(parseMuseControlCommand(text)).toEqual(expected);
  });
});
