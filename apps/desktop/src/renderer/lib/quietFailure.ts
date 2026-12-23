import { captureError } from "../../shared/sentry/capture";
import { parseCodedErrorMessage } from "../../shared/codedError";

const CODE = /^[A-Za-z][A-Za-z0-9_]{0,60}$/;

/**
 * Reports a failure the person does not see, where the flow goes on without
 * the answer. Only the step and the error's class and code go out: the
 * message can hold a path, a project name, a prompt or a survey answer.
 */
export function reportQuietFailure(area: "project_flow" | "survey" | "chat_turn", step: string, error: unknown): void {
  const code = parseCodedErrorMessage(error).code;
  captureError(new Error(`${area} step failed: ${step}`), {
    fingerprint: ["quiet-failure", area, step],
    tags: {
      area,
      step,
      error_kind: error instanceof Error ? error.name : typeof error,
      ...(code && CODE.test(code) ? { error_code: code } : {}),
    },
    level: "warning",
    handled: true,
  });
}
