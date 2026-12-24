import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AdeExpectedError } from "../../../shared/expectedError";
import { augmentProcessPathWithShellAndKnownCliDirsAsync, setPathEnvValue } from "../ai/cliExecutableResolver";
import { findWindowsGitBash } from "../ai/windowsGitBash";
import { watchCommandEnd, type CommandEnd } from "../shared/commandEnd";
import { userProcessEnv } from "../shared/hostRuntimeEnv";
import { resolveWindowsCmdInvocation, shouldUseWindowsCmdWrapper } from "../shared/processExecution";
import { isWindowsUncLikePath, resolvePathWithinRoot, signalChildProcessTree, signalProcessGroup } from "../shared/utils";

/**
 * `ade secrets exec -- <command>`: run a command with the project's secrets in
 * its environment, without the agent that asked ever holding a value.
 *
 * The brain spawns the command itself, so the values go only into the child's
 * environment. Its output comes back to the caller with every secret value
 * masked: the exact text, and its base64, base64url and URL-encoded forms. A
 * value shorter than {@link MIN_MASKED_LENGTH} characters is not masked (it
 * would blank out ordinary words); the result names those secrets so the
 * caller can say so.
 *
 * Stated limit: masking is best effort. A command that transforms a value in
 * some other way (reverses it, splits it) prints it. ADE never puts secrets in
 * an agent CLI's own environment for that reason.
 */

export const MIN_MASKED_LENGTH = 8;
/** Output kept per stream; the tail beyond it is dropped and said so. */
export const MAX_EXEC_OUTPUT_BYTES = 1_000_000;
export const MAX_EXEC_STDIN_BYTES = 1_000_000;
export const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60_000;
export const MAX_EXEC_TIMEOUT_MS = 60 * 60_000;
/** How long the output is still read once the command itself has exited and something it started holds it open. */
const LEFT_OUTPUT_WAIT_MS = 2_000;
const MASK = "[secret]";

export type SecretExecResult = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** Names injected into the command's environment. */
  injected: string[];
  /** Injected names whose values are too short to mask in output. */
  unmasked: string[];
};

/** Every form of a value the output is searched for, longest first. */
function maskForms(value: string): string[] {
  const forms = new Set<string>([value]);
  const bytes = Buffer.from(value, "utf8");
  forms.add(bytes.toString("base64"));
  forms.add(bytes.toString("base64").replace(/=+$/, ""));
  forms.add(bytes.toString("base64url"));
  forms.add(encodeURIComponent(value));
  return [...forms].filter((form) => form.length >= MIN_MASKED_LENGTH).sort((a, b) => b.length - a.length);
}

/** The text with every secret value (and its encoded forms) replaced by `[secret]`. */
export function maskSecretValues(text: string, values: readonly string[]): string {
  let out = text;
  const forms = [...new Set(values.flatMap((value) => (value.length >= MIN_MASKED_LENGTH ? maskForms(value) : [])))]
    .sort((a, b) => b.length - a.length);
  for (const form of forms) {
    if (out.includes(form)) out = out.split(form).join(MASK);
  }
  return out;
}

/** The end of a long output that was cut is masked like the rest. */
function maskBrokenOffValue(text: string, values: readonly string[]): string {
  let cut = 0;
  for (const form of values.filter((value) => value.length >= MIN_MASKED_LENGTH).flatMap(maskForms)) {
    let length = Math.min(form.length - 1, text.length);
    while (length > cut && !text.endsWith(form.slice(0, length))) length -= 1;
    cut = Math.max(cut, length);
  }
  return cut >= MIN_MASKED_LENGTH ? text.slice(0, -cut) + MASK : text;
}

/**
 * The env a command runs in before the secrets go in: the person's own, as a
 * terminal gets it. A brain started from the Dock or by launchd has a bare
 * PATH, without the shell's version managers (where `npx` lives), and carries
 * the host's own keys, which would turn a Node CLI into Electron.
 */
async function userCommandEnv(): Promise<NodeJS.ProcessEnv> {
  const env = userProcessEnv(process.env);
  // The terminal's order: interactive rc entries (version managers), then
  // login, then the host's, so a host `node` never shadows the person's.
  setPathEnvValue(env, await augmentProcessPathWithShellAndKnownCliDirsAsync({
    env: process.env,
    includeInteractiveShell: true,
    preferShellOrder: true,
  }));
  return env;
}

/**
 * Where `cwd` is inside one of `allowedRoots`, with links resolved on both
 * sides (`resolvePathWithinRoot`): a link inside the project that points out
 * of it, `..` steps or another machine's UNC share never let a command run
 * elsewhere with the secrets. Answers the resolved folder, or null outside.
 * A folder since deleted is still checked, so the caller hears that it is gone.
 */
function cwdWithinAllowedRoots(cwd: string, allowedRoots: readonly string[]): string | null {
  for (const root of allowedRoots) {
    try {
      return resolvePathWithinRoot(root, cwd, { allowMissing: true });
    } catch {
      // Not inside this root; try the next.
    }
  }
  return null;
}

/**
 * What a bare `sh` or `bash` runs on Windows: Git for Windows' own. `sh` is not
 * on PATH there, and the `bash` that is on it is usually the WSL launcher,
 * which runs in Linux without this environment. Any other command as given.
 */
function windowsPosixShell(file: string, env: NodeJS.ProcessEnv): string {
  const shell = process.platform === "win32" ? /^(sh|bash)(?:\.exe)?$/i.exec(file)?.[1]?.toLowerCase() : undefined;
  if (!shell) return file;
  const bash = findWindowsGitBash({ env });
  if (!bash) {
    throw new AdeExpectedError(
      `Could not start ${file}: it comes with Git for Windows, which is not installed here. Install it from https://git-scm.com/download/win, or use PowerShell: daex secrets exec -- powershell -Command '…' (a secret is $env:NAME there).`,
      "user",
    );
  }
  const sh = path.join(path.dirname(bash), "sh.exe");
  return shell === "sh" && fs.existsSync(sh) ? sh : bash;
}

export async function runWithSecrets(input: {
  command: string[];
  stdin?: string;
  cwd: string;
  /** Folders the command may run in: the project and its lanes. */
  allowedRoots: readonly string[];
  secrets: Record<string, string>;
  timeoutMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
}): Promise<SecretExecResult> {
  const { stdin } = input;
  if (stdin !== undefined && Buffer.byteLength(stdin, "utf8") > MAX_EXEC_STDIN_BYTES) {
    throw new AdeExpectedError(`secrets exec stdin must be ${MAX_EXEC_STDIN_BYTES} bytes or fewer.`, "user");
  }
  const [requestedFile, ...args] = input.command;
  if (!requestedFile) throw new AdeExpectedError("Give the command to run after `--`, e.g. `ade secrets exec -- npm run deploy`.", "user");
  // The command runs in the folder the check resolved (links followed), so a
  // link swapped after the check can't move it. Except a mapped drive that
  // resolves to a UNC share: cmd.exe refuses a UNC folder and would run the
  // command in C:\Windows, so it keeps the drive spelling the check passed.
  const requested = path.resolve(input.cwd);
  const resolved = cwdWithinAllowedRoots(requested, input.allowedRoots);
  const cwd = resolved && isWindowsUncLikePath(resolved) && !isWindowsUncLikePath(requested) ? requested : resolved;
  if (!cwd) {
    // Where the caller ran it (ADE-BRAIN-92): the answer says where it works.
    throw new AdeExpectedError(`daex secrets exec runs only inside this project or one of its lanes. Relative --cwd paths start in your current working directory. Set --cwd within one of these roots: ${input.allowedRoots.join(", ")}.`, "user");
  }
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new AdeExpectedError(`The folder to run in does not exist: ${cwd}. Relative --cwd paths start in your current working directory.`, "user");
  }
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, 1_000), MAX_EXEC_TIMEOUT_MS);
  const names = Object.keys(input.secrets).sort();
  const values = names.map((name) => input.secrets[name]!).filter(Boolean);
  const env: NodeJS.ProcessEnv = { ...(input.baseEnv ?? await userCommandEnv()), ...input.secrets };
  const file = windowsPosixShell(requestedFile, env);
  const invocation = shouldUseWindowsCmdWrapper(file)
    ? resolveWindowsCmdInvocation(file, args, env)
    : { command: file, args, windowsVerbatimArguments: false };

  return await new Promise<SecretExecResult>((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env,
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      // Its own process group off Windows, so a timeout reaches everything it
      // started (each of which holds the secrets in its environment).
      detached: process.platform !== "win32",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    let truncated = false;
    let timedOut = false;
    const take = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const room = MAX_EXEC_OUTPUT_BYTES - sizes[stream];
      if (room <= 0) {
        truncated = true;
        return;
      }
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (kept.length < chunk.length) truncated = true;
      chunks[stream].push(kept);
      sizes[stream] += kept.length;
    };
    const timer = setTimeout(() => {
      // The command itself is done: its own result counts, and what it left running stays.
      if (watch.stopWaiting()) return;
      timedOut = true;
      signalChildProcessTree(child, "SIGTERM");
      setTimeout(() => {
        if (process.platform === "win32") {
          signalChildProcessTree(child, "SIGKILL");
          return;
        }
        // The whole group, even when the command itself already exited: a
        // process it started may have ignored SIGTERM, still holding the secrets.
        try {
          if (child.pid) signalProcessGroup(child.pid, "SIGKILL");
        } catch {
          // ESRCH: the group is already gone.
        }
      }, 5_000).unref();
    }, timeoutMs);
    const onError = (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // The spawn error names the command, never a value.
      if (error.code === "ENOENT") {
        // Not installed, or not on the PATH a terminal gets: the caller's to fix.
        reject(new AdeExpectedError(`Could not start ${file}: no such command on this machine's PATH.`, "user"));
        return;
      }
      reject(new Error(`Could not start ${file}: ${error.message}`));
    };
    const onStdinError = (error: NodeJS.ErrnoException) => {
      // A command may exit without consuming all of its input.
      if (error.code !== "EPIPE") reject(error);
    };
    if (stdin !== undefined && child.stdin) {
      child.stdin.on("error", onStdinError);
      child.stdin.end(stdin, "utf8");
    }
    const finish = ({ code, signal }: CommandEnd) => {
      clearTimeout(timer);
      // A process it left running keeps the child object alive, so nothing of ours stays on it.
      child.stdin?.off("error", onStdinError).destroy();
      // Masked on the whole text, so a value split across two chunks is still
      // found. A stream cut at the limit also loses its last few characters:
      // a value cut in half there would not match any form.
      const longest = Math.max(0, ...values.flatMap((value) => maskForms(value).map((form) => form.length)));
      const text = (stream: "stdout" | "stderr") => {
        const raw = Buffer.concat(chunks[stream]).toString("utf8");
        const masked = maskSecretValues(sizes[stream] >= MAX_EXEC_OUTPUT_BYTES ? raw.slice(0, Math.max(0, raw.length - longest)) : raw, values);
        return child[stream]?.readableEnded ? masked : maskBrokenOffValue(masked, values);
      };
      const stdout = text("stdout");
      const stderr = text("stderr");
      resolve({
        exitCode: code,
        signal: signal ?? null,
        timedOut,
        stdout,
        stderr,
        truncated,
        injected: names,
        unmasked: names.filter((name) => (input.secrets[name] ?? "").length < MIN_MASKED_LENGTH),
      });
    };
    // Two seconds in total after the command itself exits, printing or not.
    const watch = watchCommandEnd(child, {
      quietMs: LEFT_OUTPUT_WAIT_MS,
      maxMs: LEFT_OUTPUT_WAIT_MS,
      onStdout: take("stdout"),
      onStderr: take("stderr"),
      onError,
      onEnd: finish,
    });
  });
}
