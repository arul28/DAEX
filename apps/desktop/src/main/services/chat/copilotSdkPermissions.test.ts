import { describe, expect, it } from "vitest";
import { QUESTION_DECLINED_MODEL_MESSAGE, QUESTION_UNANSWERED_MODEL_MESSAGE } from "../../../shared/pendingInputAnswers";
import { copilotUserInputReply } from "./copilotSdkPermissions";
import { copilotDecisionLabel } from "./copilotSdkProtocol";

// Assisted counts an answer labeled `human_response` as the person's own authority.
describe("copilotDecisionLabel", () => {
  const automatic = { kind: "approve-once", approvedInteractively: false };
  const onCard = { kind: "approve-once", approvedInteractively: true };
  it.each([
    ["an automatic approval", "permission_request", automatic, {}, "host_policy"],
    ["an Assisted approval", "permission_request", automatic, { assisted: true }, "assisted_approval"],
    ["the person's approval", "permission_request", onCard, { byPerson: true }, "human_response"],
    ["the person's refusal", "permission_request", { kind: "reject" }, { byPerson: true }, "human_response"],
    ["an agent's answer on a card", "permission_request", onCard, {}, undefined],
    ["a refusal nobody gave", "permission_request", { kind: "reject" }, {}, undefined],
  ] as const)("names who gave %s", (_label, waiter, result, answeredBy, source) => {
    expect(copilotDecisionLabel(waiter, result, { waiterId: "w", ...answeredBy })?.source).toBe(source);
  });
});

describe("copilotUserInputReply", () => {
  // Copilot's ask_user answer has no refusal field, so whatever `answer` holds
  // reaches the model as the user's own words. A decline sent as "" read as
  // "the user typed nothing", and the model carried on with its own pick.
  const reply = (decision: string, answer?: string, extra: { timedOut?: boolean } = {}) => copilotUserInputReply(
    { decision, answers: answer === undefined ? {} : { q: [answer] }, responseText: null, ...extra },
    "q",
    ["Postgres", "SQLite"],
  );

  it("tells the model a decline was a decline, not an empty answer", () => {
    expect(reply("decline")).toEqual({ answer: QUESTION_DECLINED_MODEL_MESSAGE, wasFreeform: true, answeredByPerson: false });
    expect(reply("accept", "")).toEqual({ answer: "", wasFreeform: true, answeredByPerson: true });
  });

  it("says a card closed without a decision went unanswered", () => {
    expect(reply("cancel").answer).toBe(QUESTION_UNANSWERED_MODEL_MESSAGE);
    expect(reply("accept", "Postgres", { timedOut: true }).answer).toBe(QUESTION_UNANSWERED_MODEL_MESSAGE);
  });

  it("passes a real answer through, marking a picked choice", () => {
    expect(reply("accept", "SQLite")).toEqual({ answer: "SQLite", wasFreeform: false, answeredByPerson: true });
    expect(reply("accept", "MySQL")).toEqual({ answer: "MySQL", wasFreeform: true, answeredByPerson: true });
  });

  it.each<[string[], string | null, string]>([
    [["SQLite", "Postgres"], null, "SQLite\nNote: Postgres"],
    [["SQLite", "SQLite"], null, "SQLite\nNote: SQLite"],
    [["SQLite"], "Postgres", "SQLite\nNote: Postgres"],
    [["SQLite"], "only locally", "SQLite\nNote: only locally"],
    [["SQLite", "only locally"], "only locally", "SQLite\nNote: only locally"],
    [[], "only locally", "only locally"],
  ])("keeps one Copilot pick and its note for %j with text %s", (values, responseText, answer) => {
    expect(copilotUserInputReply(
      { decision: "accept", answers: { q: values }, responseText },
      "q", ["Postgres", "SQLite"],
    )).toEqual({ answer, wasFreeform: true, answeredByPerson: true });
  });

  it("ignores inherited answers on a Copilot card", () => {
    const answers = Object.create({ q: ["SQLite"] });
    expect(copilotUserInputReply({ decision: "accept", answers, responseText: "local" }, "q", ["SQLite"]))
      .toEqual({ answer: "local", wasFreeform: true, answeredByPerson: true });
  });

  it("retains a separate Copilot note identical to the raw pick", () => {
    expect(copilotUserInputReply({
      decision: "accept", rawAnswers: { q: "SQLite" }, answers: { q: ["SQLite"] }, responseText: "SQLite",
    }, "q", ["Postgres", "SQLite"])).toEqual({
      answer: "SQLite\nNote: SQLite", wasFreeform: true, answeredByPerson: true,
    });
  });
});
