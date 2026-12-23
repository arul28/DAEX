import { spawnSync } from "node:child_process";
import { gitNotFoundMessage, knownGitExecutable, runGit } from "../git/git";
import {
  GIT_CONFIG_OVERRIDE_ARGS,
  GIT_NO_LAZY_FETCH_ENV,
  GIT_NO_PROMPT_ENV,
  GIT_PROJECT_ENV,
  GIT_READ_ENV,
} from "../git/gitReadEnv";

/**
 * Questions to a project's git that are asked both on the spot (`answerNow`,
 * the thread waits) and in the background (`answerLater`). A question is a
 * generator: it yields what to ask and gets git's answer, or null when git
 * gave none in time.
 */
export type Ask = { cwd: string; args: string[]; stdin?: string };
export type Answer = { status: number; stdout: string; stderr: string } | null;
/** The `status` of an answer longer than `ANSWER_MAX_BYTES`. Not the same as none: what is in the repository makes it long. */
export const TOO_LONG = -1;
export type Asking<T> = Generator<Ask, T, Answer>;

/** For all that one question asks while the thread waits. */
const SYNC_LIMIT_MS = 5_000;
const BACKGROUND_LIMIT_MS = 15_000;
export const ANSWER_MAX_BYTES = 64 * 1024 * 1024;

const ASK_ENV: NodeJS.ProcessEnv = {
  ...GIT_PROJECT_ENV,
  ...GIT_READ_ENV,
  ...GIT_NO_PROMPT_ENV,
  ...GIT_NO_LAZY_FETCH_ENV,
  GIT_CEILING_DIRECTORIES: undefined,
  GIT_LITERAL_PATHSPECS: undefined,
  GIT_GLOB_PATHSPECS: undefined,
  GIT_NOGLOB_PATHSPECS: undefined,
  GIT_ICASE_PATHSPECS: undefined,
};

export function answerNow<T>(asking: Asking<T>): T {
  const until = Date.now() + SYNC_LIMIT_MS;
  let step = asking.next();
  while (!step.done) {
    const { cwd, args, stdin = "" } = step.value;
    const left = until - Date.now();
    const git = knownGitExecutable();
    let answer: Answer = null;
    if (!git) {
      answer = { status: 127, stdout: "", stderr: gitNotFoundMessage() };
    } else if (left > 0) {
      const result = spawnSync(git, [...GIT_CONFIG_OVERRIDE_ARGS, ...args], {
        cwd,
        env: { ...process.env, ...ASK_ENV },
        encoding: "utf8",
        input: stdin,
        timeout: left,
        maxBuffer: ANSWER_MAX_BYTES,
        windowsHide: true,
      });
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") {
        answer = { status: TOO_LONG, stdout: "", stderr: "" };
      } else if (!result.error && result.status !== null) {
        answer = { status: result.status, stdout: result.stdout, stderr: result.stderr };
      }
    }
    step = asking.next(answer);
  }
  return step.value;
}

export async function answerLater<T>(asking: Asking<T>): Promise<T> {
  let step = asking.next();
  while (!step.done) {
    const { cwd, args, stdin } = step.value;
    const answer = await runGit(args, { cwd, env: ASK_ENV, stdin, timeoutMs: BACKGROUND_LIMIT_MS, maxOutputBytes: ANSWER_MAX_BYTES }).then(
      (result): Answer => {
        if (result.stdoutTruncated) return { status: TOO_LONG, stdout: "", stderr: "" };
        if (result.timedOut || result.cancelled) return null;
        return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      },
      () => null,
    );
    step = asking.next(answer);
  }
  return step.value;
}
