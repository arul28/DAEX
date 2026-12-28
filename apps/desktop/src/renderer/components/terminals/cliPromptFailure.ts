import { expectedErrorKind } from "../../../shared/expectedError";
import { isRemoteMachineAwayError, isRemoteCallNotSentError } from "../../../shared/runtimeErrors";
import { captureProblem } from "../../../shared/sentry/capture";

type Operation = "upload" | "interrupt" | "reporting" | "commands" | "mentions" | "models";
const reported = new Set<Operation>();

// Search can run on every keystroke. Report each operation once per window,
// without forwarding the server's error text, paths or the user's query.
export function reportCliPromptFailure(operation: Operation, error: unknown): void {
  if (reported.has(operation) || expectedErrorKind(error) || isRemoteMachineAwayError(error)
    || isRemoteCallNotSentError(error) || (error instanceof Error && error.name === "AbortError")) return;
  reported.add(operation);
  captureProblem("CLI prompt operation failed", { level: "warning", fingerprint: ["cli-prompt", operation] });
}
