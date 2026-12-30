import { QUESTION_SKIPPED_FOR_REPLY_ANSWER as skipped } from "../../../../../shared/pendingInputAnswers";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpElicitationContent, mcpElicitationQuestions } from "../../mcpElicitation";
import { elicitationToGrokAnswer, grokQuestionsToElicitation } from "./grokAskUserQuestion";
import { grokAutoEditAllowOption as answer } from "./grok";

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

  it("shows the same top-level anyOf choices that accept a folded Other reply", () => {
    const schema = {
      required: ["q1"], properties: {
        q1: { type: "string", anyOf: [{ const: "Red", title: "Warm" }, { const: "Blue", title: "Cool" }] },
        q1_other: { type: "string" },
      },
    };
    const options = { foldOtherFields: true };
    expect(mcpElicitationQuestions(schema, options)).toMatchObject([{
      id: "q1", allowsFreeform: true, options: [{ value: "Red", label: "Warm" }, { value: "Blue", label: "Cool" }],
    }]);
    const content = mcpElicitationContent(schema, { q1: ["Blue", "teal"] }, null, options);
    expect(elicitationToGrokAnswer({ questions: request.questions.slice(0, 1) }, { action: "accept", content }))
      .toEqual({ outcome: "accepted", answers: { "Which color: red or blue?": "Blue, teal" } });
  });

  it("requires a pick or an explicit Other answer and keeps single-question multi-select arrays", () => {
    const one = { ...request, questions: request.questions.slice(1) };
    const schema = grokQuestionsToElicitation(one)!.requestedSchema;
    const respond = (answers: Record<string, string> | undefined, note: string | null = null) =>
      mcpElicitationContent(schema, answers, note, { foldOtherFields: true });
    expect(() => respond({ q1: skipped, q1_other: skipped })).toThrow();
    expect(respond(undefined, "S")).toEqual({ q1: ["S"] });
    expect(respond({ q1: "S" }, "custom")).toEqual({ q1: ["S"], q1_other: "custom" });
    for (const content of [respond({ q1_other: "custom" }), respond({ q1: "custom" })]) {
      expect(elicitationToGrokAnswer(one, { action: "accept", content }))
        .toEqual({ outcome: "accepted", answers: { "Which sizes?": ["custom"] } });
    }
  });

  it("tells Grok the person skipped, for a decline or a cancel", () => {
    expect(elicitationToGrokAnswer(request, { action: "decline" })).toEqual({ outcome: "skip_interview" });
    expect(elicitationToGrokAnswer(request, { action: "cancel" })).toEqual({ outcome: "skip_interview" });
    expect(grokQuestionsToElicitation({ questions: [] })).toBeNull();
  });
});

describe("Grok accept edits answer", () => {
  // Request shapes captured live from Grok 1.0.112 over stdio at `default`.
  const options = [{ optionId: "allow-edits-session" }, { optionId: "allow-once" }, { optionId: "reject-once" }];
  let root = "";
  let lane = "";
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-accept-edits-"));
    lane = path.join(root, "lane");
    fs.mkdirSync(lane);
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const edit = (
    filePath: string,
    extra: { kind?: "edit" | "execute"; variant?: string; meta?: Record<string, unknown>; input?: Record<string, unknown> } = {},
  ) => ({
    toolCall: {
      toolCallId: "t1",
      kind: extra.kind ?? "edit",
      rawInput: { variant: extra.variant ?? "Write", file_path: filePath, content: "x", ...extra.input },
    },
    options,
    ...(extra.meta ? { meta: extra.meta } : {}),
  });

  it("answers the session-wide allow only for a measured, unmarked edit inside the lane", () => {
    expect(answer(edit(path.join(lane, "src", "a.ts")), { cwd: lane })).toBe("allow-edits-session");
    expect(answer(edit("src/a.ts", { variant: "SearchReplace", input: { old_string: "a", new_string: "b" } }), { cwd: lane }))
      .toBe("allow-edits-session");
    for (const outside of [path.join(root, "lane-other", "a.ts"), "../outside.txt", "~/notes.txt"]) {
      expect(answer(edit(outside), { cwd: lane }), outside).toBeNull();
    }
    // Windows drops trailing dots and spaces, so `.git.` is `.git`.
    for (const gitPath of [".git/hooks/pre-commit", ".GIT/config", ".git./hooks/pre-commit", ".git ", "a.txt:stream"]) {
      expect(answer(edit(gitPath), { cwd: lane }), gitPath).toBeNull();
    }
    // Off Windows a backslash is part of a name, which the shared walk would split.
    expect(answer(edit("src\\generated/a.ts"), { cwd: lane })).toBe(process.platform === "win32" ? "allow-edits-session" : null);
    expect(answer(edit(".claude/settings.json", { meta: { kind: "claude_settings" } }), { cwd: lane })).toBeNull();
    expect(answer(edit("a.sh", { kind: "execute" }), { cwd: lane })).toBeNull();
    expect(answer(edit("a.ts", { variant: "MultiEdit" }), { cwd: lane })).toBeNull();
    expect(answer(edit("a.ts", { input: { edits: [{ file_path: "/elsewhere/b.ts" }] } }), { cwd: lane })).toBeNull();
  });

  it("judges a link inside the lane by where it points, even when that is missing", () => {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.mkdirSync(path.join(root, "outside"));
    fs.symlinkSync(path.join(root, "outside"), path.join(lane, "linkout"), linkType);
    fs.symlinkSync(path.join(root, "missing"), path.join(lane, "dangling"), linkType);
    expect(answer(edit("linkout/y.txt"), { cwd: lane })).toBeNull();
    expect(answer(edit("dangling/y.txt"), { cwd: lane })).toBeNull();
    expect(answer(edit("new/y.txt"), { cwd: lane })).toBe("allow-edits-session");
  });
});
