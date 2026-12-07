/**
 * The private PTY a terminal-free CLI sign-in runs in, shared by the provider
 * account runner (Claude Code, Codex) and the agent CLI runner (Grok, Devin,
 * Muse, Copilot, Droid, Kimi): spawning the CLI in the machine's PTY host,
 * wide enough that its link never wraps, stopping it (the whole tree on
 * Windows), and reading its output for the sign-in link and a device code.
 */
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { IPty } from "node-pty";
import type * as NodePty from "node-pty";
import { stripAnsi } from "../../../shared/ansiStrip";
import { captureProblem } from "../../../shared/sentry/capture";
import { ensureNodePtySpawnHelperExecutable } from "../pty/nodePtySpawnHelper";
import { backgroundPtyReady, hostedPtySpawner, stopBackgroundPty } from "../pty/backgroundPty";
import { resolveCliSpawnInvocation } from "./processExecution";
import { BRAND } from "../../../shared/brand";

/** A sign-in nobody finishes in this long is abandoned; the CLI is stopped. */
export const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** A finished login stays readable this long, so the last poll sees the result. */
export const LOGIN_FINISHED_RETENTION_MS = 2 * 60_000;
/** The output a status carries: the last few KB, enough for the link and the prompt. */
export const LOGIN_OUTPUT_LIMIT = 8_000;
/** Wide enough that the CLI never wraps the sign-in link across lines. */
const PTY_COLS = 400;
const PTY_ROWS = 40;

const URL_PATTERN = /https:\/\/[^\s"'<>`]+/g;
/** A device sign-in's one-time code, e.g. `ABCD-EFGHI`. */
const DEVICE_CODE_PATTERN_ALL = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/g;
const DEVICE_CODE_EXACT = /^[A-Z0-9]{4}-[A-Z0-9]{4,6}$/;
/**
 * A CLI asking for a code pasted from the browser. Any run of spaces between
 * the words: a cursor move and a printed space can both stand in one gap.
 */
export const CODE_PROMPT_PATTERN = /paste\s+(?:the\s+)?(?:authorization\s+)?code|enter\s+(?:the\s+)?(?:authorization\s+)?code|code\s+here/i;
/**
 * The pause between a pasted code and its Enter. A CLI with a full-screen
 * input (Claude Code's `setup-token`) takes a long code and an Enter that
 * arrive in one read as a paste and never submits it; a key on its own is
 * read as Enter. Measured on Claude Code 2.1.322: 5 ms already works.
 */
export const LOGIN_CODE_ENTER_DELAY_MS = 150;
/**
 * A CLI refusing a pasted code. Each pattern ends the sign-in on the CLI's
 * output, at once, with its own reason: Claude Code's `setup-token` prints
 * "OAuth error: …" and waits on "Press Enter to retry", and CLIs that exit on
 * a bad code (`claude auth login`: "Login failed: …", Devin: "Error: Failed
 * to exchange code …") end here before their exit does. The first group is
 * the reason, read only once its line has ended, so a reason split across
 * two reads is never cut.
 */
const CODE_REJECTED_PATTERNS: readonly RegExp[] = [
  /OAuth error:\s*([^\n]+)\n/i,
  /Login failed:\s*([^\n]+)\n/i,
  /(That code wasn't accepted[^\n]*)\n/i,
  /(Failed to exchange code[^\n]*)\n/i,
];

const requireFromRuntime = createRequire(
  typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url),
);

function loadPty(): Pick<typeof NodePty, "spawn"> {
  // Off the brain's thread: on Windows node-pty's spawn builds the ConPTY and
  // starts the CLI synchronously, seconds on a busy machine. The fallback
  // (ADE_DISABLE_SUPERVISED_PTY_HOST=1) loads node-pty here, at first use:
  // it is native and external to both bundles.
  return hostedPtySpawner() ?? (requireFromRuntime("node-pty") as typeof NodePty);
}

/** What a sign-in runner uses of its PTY. */
export type LoginPty = Pick<IPty, "pid" | "write" | "onData" | "onExit" | "kill">;

/** The PTY behind each `LoginPty`, for `stopLoginPty`. */
const ptyOfLogin = new WeakMap<LoginPty, IPty>();

/**
 * A hosted PTY starts after `spawn` returns, so a start the host cannot make
 * arrives as an exit, not a throw. Its exit waits for the start to settle and,
 * on a failed start, the reason is printed first: a runner words a failed
 * sign-in from the CLI's last line, so the person reads why it never ran.
 */
function loginPtyOf(pty: IPty, command: string): LoginPty {
  const ready = backgroundPtyReady(pty);
  const dataListeners = new Set<(data: string) => void>();
  pty.onData((data) => {
    for (const listener of dataListeners) listener(data);
  });
  const login: LoginPty = {
    get pid() {
      return pty.pid;
    },
    write: (data) => pty.write(data),
    kill: (signal) => pty.kill(signal),
    onData: (listener) => {
      dataListeners.add(listener);
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit: (listener) =>
      pty.onExit((event) => {
        void ready.then(
          () => listener(event),
          (error: unknown) => {
            // The host's own prefix names DAEX's plumbing, not the problem.
            const reason = (error instanceof Error ? error.message : String(error)).replace(/^PTY host spawn failed:\s*/, "");
            const line = `Could not start the sign-in command (${command}): ${reason}\r\n`;
            // It no longer throws to the caller, so report it here (no path or text).
            captureProblem("A sign-in CLI could not be started in the PTY host", {
              tags: { area: "cli_login_pty" },
              extra: { code: (error as NodeJS.ErrnoException | null)?.code ?? null },
              fingerprint: ["cli-login-pty", "host-spawn-failed"],
            });
            for (const onData of dataListeners) onData(line);
            listener(event);
          },
        );
      }),
  };
  ptyOfLogin.set(login, pty);
  return login;
}

/**
 * Spawns a sign-in CLI in a private PTY in the home folder, in the machine's
 * PTY host. Throws when it cannot even ask (the spawn helper is broken); a
 * start the host then fails ends the PTY with the reason as its last line.
 */
export function spawnLoginPty(command: string, args: string[], env: NodeJS.ProcessEnv): LoginPty {
  // The same repair a terminal makes first: a helper that lost its execute
  // bit fails every sign-in with "posix_spawnp failed".
  const spawnHelperRepair = ensureNodePtySpawnHelperExecutable();
  if (spawnHelperRepair.status === "failed") {
    captureProblem("A sign-in's terminal helper could not be made executable", {
      tags: { area: "cli_login_pty" },
      extra: { path: spawnHelperRepair.path ?? "", error: spawnHelperRepair.error },
      fingerprint: ["cli-login-pty", "spawn-helper-chmod-failed"],
    });
    // The spawn would only fail with "posix_spawnp failed"; say what is wrong.
    throw new Error(
      `${BRAND.NAME}'s terminal helper (${spawnHelperRepair.path ?? "node-pty spawn-helper"}) is not executable and could not be fixed: ${spawnHelperRepair.error}`,
    );
  }
  const invocation = resolveCliSpawnInvocation(command, args, env);
  // A cmd.exe wrapper carries one pre-quoted command line; node-pty must not
  // quote it again.
  const ptyArgs = invocation.windowsVerbatimArguments ? invocation.args.join(" ") : invocation.args;
  const pty = loadPty().spawn(invocation.command, ptyArgs, {
    name: "xterm-256color",
    cols: PTY_COLS,
    rows: PTY_ROWS,
    cwd: os.homedir(),
    env: env as Record<string, string>,
  });
  return loginPtyOf(pty, command);
}

/**
 * Stops a sign-in's CLI and what it started: through its PTY host (which on
 * Windows lists the tree with taskkill while the ConPTY leader still exists),
 * or, in-process, the same order here. `sync` is for process exit, which
 * cannot wait for a promise.
 */
export function stopLoginPty(pty: Pick<IPty, "pid" | "kill"> | null, options: { sync?: boolean } = {}): void {
  if (!pty) return;
  stopBackgroundPty(ptyOfLogin.get(pty as LoginPty) ?? pty, options);
}

/**
 * The CLI's raw output as text: no terminal escapes, a lone carriage return
 * or a cursor move to another row read as a line break, a cursor move along
 * the row read as a space, and every pasted code blanked. Windows' ConPTY
 * sends a CLI's blank lines and runs of spaces as cursor moves, full-screen
 * TUIs (Droid) draw their words apart with them, and Claude Code puts each
 * word of its paste prompt at a column (`ESC[8G`). Without these a link runs
 * into the next word and a prompt reads as one word.
 */
export function cleanLoginOutput(raw: string, submittedCodes: readonly string[]): string {
  const input = raw
    // Cursor position (row;col H / f), up, down, next or previous line, and
    // row (d) or rows down (e) all leave the row: a line break.
    .replace(/\u001b\[\d*(?:;\d*)?[Hf]/g, "\n")
    .replace(/\u001b\[\d*[ABEFde]/g, "\n")
    // Forward, back, to a column (G, `) or columns on (a) stay on the row:
    // a word gap.
    .replace(/\u001b\[\d*[CDGa`]/g, " ");
  let text = stripAnsi(input).replace(/\r(?!\n)/g, "\n");
  for (const code of submittedCodes) text = text.split(code).join("[code]");
  return text;
}

/**
 * The last `count` lines that hold text. Blank lines do not count: a TUI that
 * redraws moves the cursor up and down, and each move reads as a line break.
 */
export function lastTextLines(text: string, count: number): string {
  return text.split("\n").filter((line) => line.trim()).slice(-count).join("\n");
}

/** The sign-in link in the CLI's output: one on `hosts` first, else the first link. */
export function findSignInUrl(text: string, hosts: readonly string[]): string | null {
  const urls = (text.match(URL_PATTERN) ?? []).map((url) => url.replace(/[).,;\]]+$/, ""));
  if (urls.length === 0) return null;
  const isAuthHost = (url: string) => {
    try {
      const host = new URL(url).hostname;
      return hosts.some((candidate) => host === candidate || host.endsWith(`.${candidate}`));
    } catch {
      return false;
    }
  };
  return urls.find(isAuthHost) ?? urls[0] ?? null;
}

/**
 * The last device code in the output, links removed first (a device link can
 * carry the code too). The last one: it is what a CLI prints before it waits,
 * and a redrawing TUI prints it many times. A CLI that prints the code only on
 * its link (Grok's and Kimi's `user_code`, Muse's `code`) gets it from there.
 */
export function findDeviceCode(text: string): string | null {
  const printed = text.replace(URL_PATTERN, " ").match(DEVICE_CODE_PATTERN_ALL)?.at(-1);
  if (printed) return printed;
  for (const url of (text.match(URL_PATTERN) ?? []).reverse()) {
    try {
      const params = new URL(url.replace(/[).,;\]]+$/, "")).searchParams;
      const code = (params.get("user_code") ?? params.get("code"))?.trim();
      if (code && DEVICE_CODE_EXACT.test(code)) return code;
    } catch {
      // Not a link the URL parser takes; the next one may be.
    }
  }
  return null;
}

/** The CLI's last non-empty output line, as a failure reason. */
export function lastOutputLine(text: string): string | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? null;
}

/** The part of a sign-in record the output reader and the code paste share. */
export type LoginOutputRecord = {
  rawOutput: string;
  /** Codes pasted into this sign-in, redacted from the output if the CLI echoes them. */
  submittedCodes: string[];
  /** Output since the last pasted code; null before one. Only it can show the code prompt again. */
  rawSinceSubmit: string | null;
  pty: { write: (data: string) => void } | null;
  status: { state: string; output: string; url: string | null; deviceCode?: string; awaitingCode: boolean; checkingCode?: boolean };
};

/** One read of the CLI's output: the whole cleaned text, and the CLI's reason for refusing the pasted code, once it printed one. */
export type LoginOutputRead = { text: string; rejection: string | null };

/** The CLI's reason for refusing a pasted code, from its output since the paste; null when it printed none. */
function findCodeRejection(textSinceSubmit: string): string | null {
  for (const pattern of CODE_REJECTED_PATTERNS) {
    const reason = pattern.exec(textSinceSubmit)?.[1]?.trim();
    if (reason) return reason;
  }
  return null;
}

/**
 * Reads one chunk of the CLI's output into the record: the cleaned output,
 * the sign-in link, the device code, and whether it takes a pasted code.
 * `pasteCode: "prompt"` offers the paste box while the CLI's prompt shows.
 * `pasteCode: "while-waiting"` offers it from the moment the link is printed
 * until a code is pasted, for a CLI whose sign-in page always ends in a code
 * (Claude Code, Devin): a prompt the reader misses must not hide the box.
 * Returns the whole cleaned text, and the CLI's refusal of a pasted code
 * (the runner ends the sign-in with it at once, with Try again, never after
 * the 10-minute timeout).
 */
export function readLoginOutput(
  record: LoginOutputRecord,
  data: string,
  options: { hosts: readonly string[]; deviceCode: boolean; pasteCode: false | "prompt" | "while-waiting"; promptTailLines: number },
): LoginOutputRead {
  record.rawOutput = `${record.rawOutput}${data}`.slice(-LOGIN_OUTPUT_LIMIT * 2);
  const text = cleanLoginOutput(record.rawOutput, record.submittedCodes);
  record.status.output = text.slice(-LOGIN_OUTPUT_LIMIT);
  // Read again on every chunk: a link split across two reads is cut off in
  // the first one, and the next read completes it.
  record.status.url = findSignInUrl(text, options.hosts) ?? record.status.url;
  if (options.deviceCode) {
    const deviceCode = findDeviceCode(text);
    if (deviceCode) record.status.deviceCode = deviceCode;
  }
  if (record.rawSinceSubmit !== null) record.rawSinceSubmit = `${record.rawSinceSubmit}${data}`.slice(-LOGIN_OUTPUT_LIMIT);
  if (options.pasteCode) {
    // The prompt can be followed by the CLI's own "Signed in", so only the
    // latest lines decide whether it is still waiting. After a paste, the
    // prompt it answered is still there; only a new one counts.
    const promptText = record.rawSinceSubmit === null ? text : cleanLoginOutput(record.rawSinceSubmit, record.submittedCodes);
    const waitingForFirstCode = options.pasteCode === "while-waiting" && record.rawSinceSubmit === null && record.status.url !== null;
    record.status.awaitingCode = waitingForFirstCode || CODE_PROMPT_PATTERN.test(lastTextLines(promptText, options.promptTailLines));
  }
  let rejection: string | null = null;
  if (record.rawSinceSubmit !== null) {
    // The CLI's answer to the pasted code.
    rejection = findCodeRejection(cleanLoginOutput(record.rawSinceSubmit, record.submittedCodes));
    // A new prompt means the code was taken and another is asked for.
    if (record.status.awaitingCode || rejection) record.status.checkingCode = false;
  }
  return { text, rejection };
}

/** Types a code pasted from the browser into the CLI, or throws why it cannot. */
export function writeLoginCode(record: LoginOutputRecord, code: unknown): void {
  const trimmed = typeof code === "string" ? code.trim() : "";
  if (!trimmed) throw new Error("Paste the code from the browser first.");
  if (!record.pty || record.status.state !== "running") {
    throw new Error("This sign-in is not waiting for a code any more.");
  }
  // A paste as short as "y" would blank every match in the output.
  if (trimmed.length >= 4) record.submittedCodes.push(trimmed);
  record.rawSinceSubmit = "";
  const pty = record.pty;
  // The code, then Enter on its own: in one write Claude Code's input takes
  // both as a paste and sits on the masked code.
  pty.write(trimmed);
  const enter = setTimeout(() => {
    if (record.pty === pty && record.status.state === "running") pty.write("\r");
  }, LOGIN_CODE_ENTER_DELAY_MS);
  enter.unref?.();
  record.status.awaitingCode = false;
  record.status.checkingCode = true;
}
