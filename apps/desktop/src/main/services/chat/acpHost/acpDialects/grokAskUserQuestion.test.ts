import { describe, expect, it } from "vitest";
import { mcpElicitationContent, mcpElicitationQuestions } from "../../mcpElicitation";
import { elicitationToGrokAnswer, grokQuestionsToElicitation } from "./grokAskUserQuestion";

// The wire shapes checked live against Grok 1.0.92: a wrong answer shape makes
// Grok's tool fail with "Client returned an invalid response to user question".
const request = {
  sessionId: "s1",
  toolCallId: "call-1",
  questions: [
    { question: "Which color: red or blue?", options: [{ label: "Red", description: "Choose red." }, { label: "Blue", description: "Choose blue." }], multiSelect: null },
    { question: "Which sizes?", options: [{ label: "S" }, { label: "M" }, { label: "L" }], multiSelect: true },
  ],
};

describe("Grok's ask_user_question on the shared answer card", () => {
  it("asks each question as a form field and answers in Grok's own shape", () => {
    const form = grokQuestionsToElicitation(request);
    expect(form).toMatchObject({ sessionId: "s1", toolCallId: "call-1", mode: "form" });
    const questions = mcpElicitationQuestions(form!.requestedSchema, { foldOtherFields: true });
    expect(questions.map((question) => [question.id, question.question, question.options?.map((option) => option.label), question.multiSelect ?? false]))
      .toEqual([["q1", "Which color: red or blue?", ["Red", "Blue"], false], ["q2", "Which sizes?", ["S", "M", "L"], true]]);
    // Grok's explanation of each choice reaches the card.
    expect(questions[0]!.options?.map((option) => option.description)).toEqual(["Choose red.", "Choose blue."]);

    // A pick on the first, two picks and the person's own words on the second.
    const content = mcpElicitationContent(form!.requestedSchema, { q1: "Blue", q2: ["S", "L", "XL please"] }, null, { foldOtherFields: true });
    expect(elicitationToGrokAnswer(request, { action: "accept", content })).toEqual({
      outcome: "accepted",
      answers: { "Which color: red or blue?": "Blue", "Which sizes?": ["S", "L", "XL please"] },
    });
  });

  it("tells Grok the person skipped, for a decline or a cancel", () => {
    expect(elicitationToGrokAnswer(request, { action: "decline" })).toEqual({ outcome: "skip_interview" });
    expect(elicitationToGrokAnswer(request, { action: "cancel" })).toEqual({ outcome: "skip_interview" });
    expect(grokQuestionsToElicitation({ questions: [] })).toBeNull();
  });
});
