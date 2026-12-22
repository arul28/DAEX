import type { ExternalSessionDiscoveryRecord } from "./discoveryUtils";

/**
 * Which agent sessions ran in a plain shell. A shell row records no agent: the
 * person typed `claude` themselves. Its saved output does: a CLI prints the
 * prompts it was sent, and most print the session's id when they exit.
 */
export type ShellSessionEvidence = "output" | "time";

type ShellRun = {
  /** Epoch ms. `endedAt` is null while the shell runs. */
  startedAt: number;
  endedAt: number | null;
};

type Candidate = Pick<ExternalSessionDiscoveryRecord, "id" | "createdAt" | "updatedAt" | "preview">;

/** Output searched at most, newest last; the same size a saved terminal keeps. */
export const SHELL_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
const CHUNK_CHARS = 1024 * 1024;
/** A shorter prompt ("hi", "continue") can be in any output. */
const MIN_PROMPT_CHARS = 12;
const MAX_PROMPT_CHARS = 48;
/** A CLI writes its first record a moment after the shell starts, its last one while the shell closes. */
export const SHELL_CLOCK_SLACK_MS = 60_000;

const CONTROL_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[ -/]*[0-~]/gu;

/** Letters and digits only: a terminal wraps, indents and frames the same text in its own way. */
function comparable(text: string): string {
  return text.replace(CONTROL_SEQUENCE, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** A saved output as one comparable string, built without holding the event loop. */
export async function comparableShellOutput(raw: string): Promise<string> {
  const parts: string[] = [];
  for (let start = 0; start < raw.length; ) {
    let end = Math.min(raw.length, start + CHUNK_CHARS);
    if (end < raw.length) {
      // Cut before an escape sequence, never inside one.
      const escape = raw.lastIndexOf("\u001b", end);
      if (escape > start) end = escape;
    }
    parts.push(comparable(raw.slice(start, end)));
    start = end;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return parts.join("");
}

/**
 * How it is known that a session ran in this shell, or null when nothing says
 * so. `output`: the shell printed the session's id or its first prompt while
 * the session was in use. `time`: it began in the shell's lane while the
 * shell was open, so another terminal could have run it too.
 */
export function shellSessionEvidence(
  session: Candidate,
  args: { run: ShellRun; output: string; inShellLane: boolean },
): ShellSessionEvidence | null {
  const { run, output, inShellLane } = args;
  const id = comparable(session.id);
  if (id.length >= MIN_PROMPT_CHARS && output.includes(id)) return "output";
  if (session.createdAt === null) return null;
  const shellEnd = (run.endedAt ?? Number.POSITIVE_INFINITY) + SHELL_CLOCK_SLACK_MS;
  const overlaps = session.createdAt <= shellEnd
    && (session.updatedAt ?? session.createdAt) >= run.startedAt - SHELL_CLOCK_SLACK_MS;
  if (!overlaps) return null;
  const prompt = comparable(session.preview?.replace(/(?:\.{3}|…)$/u, "") ?? "").slice(0, MAX_PROMPT_CHARS);
  // A missing prompt proves nothing: a CLI shows a long paste as a placeholder.
  if (prompt.length >= MIN_PROMPT_CHARS && output.includes(prompt)) return "output";
  const ranInside = session.createdAt >= run.startedAt - SHELL_CLOCK_SLACK_MS
    && (session.updatedAt ?? session.createdAt) <= shellEnd;
  return inShellLane && ranInside ? "time" : null;
}
