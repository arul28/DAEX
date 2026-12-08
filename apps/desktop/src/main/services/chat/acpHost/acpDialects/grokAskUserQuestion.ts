/**
 * Grok's own ask-the-user request, `_x.ai/ask_user_question` (Grok 1.0.92;
 * older builds spelled it `x.ai/...`): its `ask_user_question` tool blocks on
 * the client's answer. DAEX answers it on the shared answer card, the same way
 * as an ACP agent's `elicitation/create` form (Antigravity's `ask_question`):
 * each question is a field `qN` with its options, and `qN_other` holds a typed
 * answer (folded into `qN` on the card).
 *
 * Request: `{ sessionId, toolCallId, questions: [{ question, options: [{ label,
 * description }], multiSelect }] }`. Answer: `AskUserQuestionExtResponse`, an
 * enum tagged by `outcome`: `{ outcome: "accepted", answers: { [question]:
 * label | labels } }`, or `skip_interview` when the person would rather not
 * answer. Checked live against Grok 1.0.92, whose errors name each field.
 */

import type { AcpCreateElicitationRequest, AcpCreateElicitationResponse } from "../acpProtocolTypes";

export const GROK_ASK_USER_QUESTION_METHODS = ["_x.ai/ask_user_question", "x.ai/ask_user_question"] as const;

type GrokQuestion = {
  question: string;
  options: Array<{ label: string; description: string | null }>;
  multiSelect: boolean;
};

const OTHER_SUFFIX = "_other";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}

/** The questions a request asks, or an empty list for a payload DAEX does not read. */
export function readGrokQuestions(params: unknown): GrokQuestion[] {
  const questions = record(params)?.questions;
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((entry) => {
    const item = record(entry);
    const question = text(item?.question);
    if (!question) return [];
    const options = (Array.isArray(item?.options) ? item.options : []).flatMap((raw) => {
      const option = record(raw);
      const label = text(option?.label);
      return label ? [{ label, description: text(option?.description) }] : [];
    });
    return [{ question, options, multiSelect: item?.multiSelect === true }];
  });
}

const fieldId = (index: number) => `q${index + 1}`;

/** The request as an ACP elicitation form, or null when it asks nothing. */
export function grokQuestionsToElicitation(params: unknown): AcpCreateElicitationRequest | null {
  const questions = readGrokQuestions(params);
  if (!questions.length) return null;
  const properties: Record<string, unknown> = {};
  questions.forEach((question, index) => {
    const id = fieldId(index);
    const title = questions.length > 1 ? `Question ${index + 1}` : "Question";
    const choices = question.options.map((option) => ({
      const: option.label,
      title: option.label,
      ...(option.description ? { description: option.description } : {}),
    }));
    if (!choices.length) {
      properties[id] = { type: "string", title, description: question.question };
      return;
    }
    properties[id] = question.multiSelect
      ? { type: "array", title, description: question.question, items: { anyOf: choices } }
      : { type: "string", title, description: question.question, oneOf: choices };
    properties[`${id}${OTHER_SUFFIX}`] = { type: "string", title: "Other" };
  });
  const request = record(params);
  return {
    ...(typeof request?.sessionId === "string" ? { sessionId: request.sessionId } : {}),
    ...(typeof request?.toolCallId === "string" ? { toolCallId: request.toolCallId } : {}),
    mode: "form",
    message: questions.length === 1 ? questions[0]!.question : "Grok has a few questions.",
    requestedSchema: { type: "object", properties, required: questions.map((_, index) => fieldId(index)) },
  };
}

/** The card's answer in Grok's own response shape. */
export function elicitationToGrokAnswer(params: unknown, response: AcpCreateElicitationResponse): Record<string, unknown> {
  if (response.action !== "accept") return { outcome: "skip_interview" };
  const content = response.content ?? {};
  const answers: Record<string, string | string[]> = {};
  readGrokQuestions(params).forEach((question, index) => {
    const id = fieldId(index);
    const raw = content[id];
    const picks = (Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw])
      .flatMap((value) => (typeof value === "string" && value.trim() ? [value.trim()] : []));
    // The person's own words (the "Other" field, or a field with no options)
    // count as an answer beside or instead of a pick.
    const typed = text(content[`${id}${OTHER_SUFFIX}`]);
    const values = typed ? [...picks, typed] : picks;
    if (!values.length) return;
    answers[question.question] = question.multiSelect ? values : values.join(", ");
  });
  return { outcome: "accepted", answers };
}
