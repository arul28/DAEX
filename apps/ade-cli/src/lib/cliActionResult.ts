import { BRAND } from "../../../desktop/src/shared/brand";
import {
  BUILT_IN_BROWSER_APPROVAL_PENDING_CODE,
  BUILT_IN_BROWSER_APPROVAL_WAIT_MS,
  parseBuiltInBrowserApprovalPending,
} from "../../../desktop/src/shared/types/builtInBrowser";
import { asString } from "./cliRequest";

export function isActionRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class CliToolError extends Error {
  details: unknown;
  /** The details go to stdout, not stderr: a caller that captures only stdout still reads the failure. */
  detailsOnStdout: boolean;

  constructor(message: string, details: unknown, options: { detailsOnStdout?: boolean } = {}) {
    super(message);
    this.details = details;
    this.detailsOnStdout = options.detailsOnStdout === true;
  }
}

/** The headline of a command that failed on the brain for a reason the brain did not word for people; the reason is `details.cause`. */
export const commandFailedMessage = (label: string): string => `Failed while running ${label}.`;
export const COMMAND_FAILED_NEXT_ACTION =
  `Run daex doctor --json to inspect local project readiness, or start ${BRAND.NAME} desktop and retry with --socket.`;

/** Formats safe human-readable recovery fields from error `details` for `--text` mode without internal `frames`. */
export function formatTextErrorRecoveryLines(errorMessage: string, details: unknown): string[] {
  if (!isActionRecord(details)) return [];
  const lines: string[] = [];
  const seen = new Set<string>([errorMessage.trim()]);
  const pushLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) return;
    if (errorMessage.includes(trimmed)) return;
    seen.add(trimmed);
    lines.push(trimmed);
  };
  if (typeof details.cause === "string" && details.cause.trim()) {
    pushLine(details.cause);
  }
  if (typeof details.hint === "string" && details.hint.trim()) {
    pushLine(details.hint);
  }
  if (typeof details.nextAction === "string" && details.nextAction.trim()) {
    pushLine(details.nextAction);
  }
  const sessionId = typeof details.sessionId === "string" ? details.sessionId.trim()
    : typeof details.chatSessionId === "string" ? details.chatSessionId.trim() : "";
  if (sessionId && !lines.some((line) => line.includes(sessionId))) {
    pushLine(`Session ID: ${sessionId}`);
  }
  if (Array.isArray(details.availableLanes) && details.availableLanes.length > 0) {
    const laneNames = details.availableLanes
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (isActionRecord(item)) {
          const id = typeof item.id === "string" ? item.id.trim() : "";
          const name = typeof item.name === "string" ? item.name.trim() : "";
          if (name && id && name !== id) return `${name} (${id})`;
          return name || id;
        }
        return "";
      })
      .filter(Boolean);
    if (laneNames.length > 0) {
      pushLine(`Available lanes: ${laneNames.join(", ")}`);
    }
  }
  return lines;
}

export function unwrapToolResult(result: unknown): unknown {
  if (!isActionRecord(result)) return result;
  if (result.isError === true) {
    const structured = result.structuredContent;
    const message =
      isActionRecord(structured) && isActionRecord(structured.error)
        ? (asString(structured.error.message) ?? `${BRAND.NAME} tool call failed.`)
        : `${BRAND.NAME} tool call failed.`;
    throw new CliToolError(message, structured ?? result);
  }
  if (result.ok === false && isActionRecord(result.error)) {
    const message = asString(result.error.message) ?? `${BRAND.NAME} action call failed.`;
    throw new CliToolError(message, result.error);
  }
  if (Object.prototype.hasOwnProperty.call(result, "structuredContent")) {
    return result.structuredContent;
  }
  return result;
}

export function unwrapActionEnvelope(value: unknown): unknown {
  if (!isActionRecord(value)) return value;
  if (
    Object.prototype.hasOwnProperty.call(value, "result") &&
    (asString(value.domain) ||
      asString(value.action) ||
      Object.prototype.hasOwnProperty.call(value, "statusHint"))
  ) {
    return value.result;
  }
  return value;
}

/**
 * Run one plan step, waiting for a human who has not yet answered "may this
 * chat use the ADE browser?".
 *
 * The desktop answers a call that needs approval within its own budget
 * (`approval_pending`) instead of holding it past the daemon bridge's liveness
 * timeout, and keeps the prompt open. Running the same call again joins that
 * prompt, so this re-runs it until the human answers or
 * {@link BUILT_IN_BROWSER_APPROVAL_WAIT_MS} passes, telling the caller once on
 * stderr what it is waiting for. A Block comes back as its own error and is
 * never retried.
 */
export async function waitThroughBrowserApproval<T>(
  run: () => Promise<T>,
  deps: {
    now?: () => number;
    notify?: (line: string) => void;
    pause?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const now = deps.now ?? Date.now;
  const notify = deps.notify ?? ((line: string) => process.stderr.write(`${line}\n`));
  const pause = deps.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let deadline: number | null = null;
  for (;;) {
    const startedAt = now();
    try {
      return await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const pending = parseBuiltInBrowserApprovalPending(message);
      if (!pending) throw error;
      const minutes = Math.round(BUILT_IN_BROWSER_APPROVAL_WAIT_MS / 60_000);
      if (deadline == null) {
        deadline = startedAt + BUILT_IN_BROWSER_APPROVAL_WAIT_MS;
        notify(`daex: waiting for the user to ${pending.waitingFor} (up to ${minutes} min)…`);
      }
      if (now() >= deadline) {
        throw new CliToolError(
          `${BUILT_IN_BROWSER_APPROVAL_PENDING_CODE}: the user has not answered the prompt to ${pending.waitingFor} after ${minutes} minutes. The prompt is still open in ${BRAND.NAME}; run the command again once they answer, or ask them to.`,
          { code: BUILT_IN_BROWSER_APPROVAL_PENDING_CODE, waitingFor: pending.waitingFor },
        );
      }
      // The desktop normally holds each call for its whole budget; an older
      // or short-circuiting one must not turn this into a hot loop.
      if (now() - startedAt < 1_000) await pause(1_000);
    }
  }
}
