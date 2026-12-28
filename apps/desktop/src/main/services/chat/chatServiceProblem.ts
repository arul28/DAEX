import { isLocalServiceDefect, reportBrainServiceProblem } from "../shared/brainServiceProblem";
import { wasReportedToSentry } from "../../../shared/sentry/capture";
import { isExpectedOutcome } from "../../../shared/sentry/expectedFailure";
import { classifyProviderAccountRefusal } from "../../../shared/providerAccountRefusal";
import { isDiskFullText } from "../../../shared/types/storage";
import { isUsageLimitFailureText } from "../../../shared/usageLimitResumePresentation";
import { isStorageNotAnsweringFailure } from "../state/unansweringRoots";

/** Only swallowed failures reach here. Avoid classifying user or provider text as a defect. */
export function reportChatPersistenceFailure(error: unknown, backupMatches: boolean): void {
  try {
    if (!(error instanceof Error) || wasReportedToSentry(error) || isExpectedOutcome(error)
      || isStorageNotAnsweringFailure(error) || isDiskFullText(error.message)) return;
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code === "ENOTDIR" || code === "EISDIR" ? "invalid_target"
      : error.message.startsWith("Refusing to persist invalid JSON payload to '") ? "invalid_state"
      : !code && isLocalServiceDefect(error) ? "write_defect" : null;
    if (reason) reportBrainServiceProblem("chat_persist", `${reason}_${backupMatches ? "backup_matches" : "backup_unconfirmed"}`);
  } catch {
    // A malformed error cannot disrupt the save fallback.
  }
}

function isChatPipelineDefect(error: unknown): boolean {
  try {
    if (!(error instanceof Error) || !isLocalServiceDefect(error) || isStorageNotAnsweringFailure(error)) return false;
    const code = (error as NodeJS.ErrnoException).code;
    if (code && code !== "SQLITE_CORRUPT" && code !== "SQLITE_NOTADB"
      && code !== "ERR_INVALID_ARG_TYPE" && code !== "ERR_OUT_OF_RANGE") return false;
    return !isDiskFullText(error.message) && !classifyProviderAccountRefusal(error.message)
      && !isUsageLimitFailureText(error.message) && !/\b(?:busy|offline|timed? ?out|network|load failed|terminated|aborted|cancell?ed|429|5\d\d)\b/i.test(error.message);
  } catch {
    return false;
  }
}

export function reportDetachedDispatch(error: unknown, provider: string): void {
  // Cursor setup rethrows an error that provider health has already handled.
  if (provider === "cursor" || !isChatPipelineDefect(error)) return;
  const family = provider === "codex" || provider === "claude" || provider === "opencode" || provider === "copilot"
    ? provider : "other";
  reportBrainServiceProblem("chat_dispatch", `${family}_defect`);
}

export function reportLaunchFailure(error: unknown, stage: string, kind: string): void {
  if (stage !== "fetch" && stage !== "checkout" && stage !== "agent") return;
  if (kind !== "chat" && kind !== "lane" && kind !== "cli") return;
  if (isChatPipelineDefect(error)) reportBrainServiceProblem("chat_launch", `${kind}_${stage}_defect`);
}
