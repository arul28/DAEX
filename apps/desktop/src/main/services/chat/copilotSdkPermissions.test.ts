import { describe, expect, it } from "vitest";
import { QUESTION_DECLINED_MODEL_MESSAGE, QUESTION_UNANSWERED_MODEL_MESSAGE } from "../../../shared/pendingInputAnswers";
import { copilotUserInputReply } from "./copilotSdkPermissions";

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
});
