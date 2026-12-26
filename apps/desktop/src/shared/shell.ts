/** Shared shell-quoting and command-line parsing utilities. */

type ShellPlatform = NodeJS.Platform | "browser";

function currentShellPlatform(): ShellPlatform {
  if (typeof process !== "undefined" && typeof process.platform === "string") return process.platform;
  if (typeof navigator !== "undefined" && /win/i.test(navigator.platform)) return "win32";
  return "browser";
}

function isWindowsPlatform(platform: ShellPlatform = currentShellPlatform()): boolean {
  return platform === "win32";
}

function quoteWindowsArg(arg: string, force = false): string {
  if (!arg.length) return "\"\"";
  if (!force && !/[\s"]/.test(arg)) return arg;
  let quoted = "\"";
  let backslashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === "\"") {
      quoted += "\\".repeat(backslashes * 2);
      quoted += "\"\"";
    } else {
      quoted += "\\".repeat(backslashes);
      quoted += char;
    }
    backslashes = 0;
  }
  quoted += "\\".repeat(backslashes * 2);
  quoted += "\"";
  return quoted;
}

/** Quote a single shell argument, adding double quotes if needed. */
export function quoteShellArg(arg: string, options: { platform?: ShellPlatform } = {}): string {
  if (!arg.length) return "\"\"";
  if (isWindowsPlatform(options.platform)) {
    return quoteWindowsArg(arg);
  }
  // zsh, the macOS shell, reads a leading `=` as a program to look up (`=ls`).
  if (/^(?!=)[a-zA-Z0-9_.:@%+=,-]+$/.test(arg)) return arg;
  if (/[\n\r\t\v\f]/.test(arg)) return quoteAnsiCArg(arg);
  return `"${arg.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** `arg` as a POSIX shell's `$'…'`, which keeps line breaks on one line. */
function quoteAnsiCArg(arg: string): string {
  const escaped = arg
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\v/g, "\\v")
    .replace(/\f/g, "\\f");
  return `$'${escaped}'`;
}

/**
 * One word of a command that is printed for a person or an agent to run: bare
 * when no shell on `platform` acts on it, so a plain command reads as typed. A
 * `\` separates folders on Windows only; a POSIX shell takes it off, and its
 * interactive line also recalls history at `!` (`quoteTypedPosixArg`).
 */
export function quotePrintedWord(word: string, platform: ShellPlatform = currentShellPlatform()): string {
  if (isWindowsPlatform(platform)) return WINDOWS_PLAIN_WORD.test(word) ? word : quotePrintedWindowsWord(word);
  return /^(?!=)[\w@%+=:,./-]+$/.test(word) ? word : quoteTypedPosixArg(word);
}

/**
 * A word that needs quotes, for a line pasted at cmd.exe or PowerShell: which
 * one is not known. Double quotes, spaces or not: `C:\r&d` is two commands to
 * cmd.exe, and `a,b` two arguments to PowerShell. Inside them PowerShell still
 * runs `$(…)`, and ends the text at a typographic quote, so it gets its
 * backtick there.
 *
 * What no spelling carries through both is replaced, so the word stays one
 * argument (measured on cmd.exe, PowerShell 5.1 and 7.7). A `"` is a `'`:
 * cmd.exe needs `""`, which 5.1 hands on as a bare `"` that splits the word
 * and swallows the ones after it. A line break or another control character is
 * a space. So is an empty word: PowerShell can drop `""`, and the flag after it
 * would become the value.
 */
function quotePrintedWindowsWord(word: string): string {
  return quoteWindowsArg((word || " ").replace(/\p{Cc}/gu, " ").replace(/"/gu, "'").replace(/[`$“”„]/gu, "`$&"), true);
}

/**
 * An id that goes into a suggested command as it is. It can come from another
 * computer, and a person or an agent pastes the command into a shell this app
 * does not know: no spaces or quotes, nothing a shell acts on, and never a
 * leading dash, which would read as a flag.
 */
const COMMAND_ID = /^\w[\w.:/@+-]{0,255}$/;

export function isCommandId(value: string): boolean {
  return COMMAND_ID.test(value);
}

/**
 * The values cmd.exe and PowerShell both read as they are, bare or (with a
 * space) in double quotes: letters and digits of any script, and the marks of
 * ids, names and paths. The list names what is safe, because what is not goes
 * on: PowerShell splits a bare `a,b` in two arguments, starts a comment at `#`
 * and a splat at `@`, and ends a string at the typographic quotes “ ” „; cmd.exe
 * splits a batch file's arguments at `=`.
 */
const WINDOWS_PLAIN_VALUE = /^[\p{L}\p{N}_.\\/][\p{L}\p{M}\p{N}_.:@+~\\/ -]*$/u;

/**
 * The same marks in one bare word, which can also be a flag. Not a bare `--`,
 * which PowerShell can take for itself, nor a flag with a `.` or `:`:
 * PowerShell reads `-foo.bar` as `-foo` and `.bar`, and gives a script the
 * word after `-foo:` as its value.
 */
const WINDOWS_PLAIN_WORD = /^(?!--$|-[^.:]*[.:])[\p{L}\p{N}_.\\/-][\p{L}\p{M}\p{N}_.:@+~\\/-]*$/u;

/** A terminal acts on these before any shell quoting counts. */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * `flag value` for a command a person or an agent runs, or null when nothing
 * makes the value safe: it would read as a flag, it holds a control character,
 * or it is no plain value on Windows, where the shell is not known and cmd.exe
 * and PowerShell quote in different ways.
 */
export function commandFlag(flag: string, value: string, platform: ShellPlatform = currentShellPlatform()): string | null {
  if (!value || value.startsWith("-") || CONTROL_CHARACTER.test(value)) return null;
  if (isWindowsPlatform(platform) && !WINDOWS_PLAIN_VALUE.test(value)) return null;
  return `${flag} ${isWindowsPlatform(platform) ? quoteWindowsArg(value) : quoteTypedPosixArg(value)}`;
}

/** Join an array of command args into a shell-safe command line. */
export function commandArrayToLine(command: string[], options: { platform?: ShellPlatform } = {}): string {
  if (!command.length) return "";
  return command.map((arg) => quoteShellArg(arg, options)).join(" ");
}

/**
 * The native Windows shells ADE can land in have mutually incompatible quoting
 * rules, so a command line is only meaningful together with the shell that will
 * receive it. `kind` picks the ruleset; `shellPath` and `command` refine the two
 * places where PowerShell's behaviour depends on more than the shell family.
 */
export type WindowsShellLineTarget = {
  kind: "powershell" | "cmd" | "git-bash";
  /** The shell executable, used to tell Windows PowerShell 5.1 from pwsh 7+. */
  shellPath?: string | null;
};

function isWindowsPowerShellFive(shellPath: string | null | undefined): boolean {
  const basename = String(shellPath ?? "powershell.exe")
    .replace(/\//g, "\\")
    .split("\\")
    .pop()
    ?.toLowerCase() ?? "";
  // pwsh is PowerShell 7+, which builds native command lines correctly.
  // Anything else reaching the powershell kind is Windows PowerShell 5.1.
  return basename !== "pwsh" && basename !== "pwsh.exe";
}

/**
 * How PowerShell builds a native process's command line from one argument.
 * "standard": pwsh 7.3+ escapes the value to CRT rules itself. The two legacy
 * modes wrap a value in double quotes *without* escaping quotes already in it,
 * so `-c model_reasoning_effort="high"` reaches the callee as
 * `model_reasoning_effort=high` unless the value is pre-escaped:
 * - "legacy-five": Windows PowerShell 5.1. It wraps a value only when it has
 *   whitespace outside a `"…"` run, counting every `"` (it ignores
 *   backslashes), and never doubles trailing backslashes.
 * - "legacy-pwsh": pwsh 7 at a `.cmd`/`.bat` shim, where it deliberately
 *   reverts to legacy passing. It does skip `\"` when deciding, and doubles
 *   trailing backslashes itself.
 * (Measured against both shells on Windows 11.)
 */
type PowerShellNativeArgMode = "standard" | "legacy-five" | "legacy-pwsh";

/** Windows PowerShell 5.1's own test for wrapping a native argument in quotes. */
function windowsPowerShellFiveWrapsNativeArg(value: string): boolean {
  let inQuote = false;
  for (const char of value) {
    if (char === "\"") inQuote = !inQuote;
    else if (!inQuote && /\s/u.test(char)) return true;
  }
  return false;
}

/**
 * The value to hand a legacy PowerShell so the callee receives `value`, or
 * null when Windows PowerShell 5.1 cannot carry it as an argument at all: a
 * value whose every space sits inside an odd run of quotes (`"a b"`,
 * `x="a b"`) is left unwrapped by 5.1 and splits at the callee.
 */
function powerShellLegacyNativeValue(value: string, mode: "legacy-five" | "legacy-pwsh"): string | null {
  const escaped = value.replace(/(\\*)"/gu, "$1$1\\\"");
  if (mode === "legacy-pwsh") return escaped;
  if (windowsPowerShellFiveWrapsNativeArg(escaped)) return escaped.replace(/(\\*)$/u, "$1$1");
  return /[ \t]/u.test(value) ? null : escaped;
}

/** One argument quoted to CRT rules, as a native command line carries it. */
function quoteCrtCommandLineArg(arg: string): string {
  if (arg.length && !/[\s"]/u.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/gu, "$1$1\\\"").replace(/(\\*)$/u, "$1$1")}"`;
}

function quotePowerShellArg(value: string, mode: PowerShellNativeArgMode): string {
  // PowerShell 5.1 drops a bare "" native argument; a literal '""' survives.
  if (!value.length) return mode !== "standard" ? "'\"\"'" : "\"\"";
  const native = mode === "standard" ? value : powerShellLegacyNativeValue(value, mode) ?? value;
  const escaped = native
    .replace(/`/gu, "``")
    .replace(/\$/gu, "`$")
    // PowerShell also ends a "…" string at the typographic quotes “ ” „, so
    // pasted text with them (`x” ; calc ; “y`) ran the middle as a command in
    // pwsh 7. They are escaped like `"`.
    .replace(/["“”„]/gu, "`$&")
    .replace(/\r/gu, "`r")
    .replace(/\n/gu, "`n")
    .replace(/\t/gu, "`t");
  return `"${escaped}"`;
}

/**
 * A quoted path is a string expression in PowerShell, not an invocation, so
 * `'C:\…\opencode.exe' serve` is a parse error rather than a launch. Anything
 * that has to be quoted therefore needs the call operator.
 */
function needsPowerShellCallOperator(command: string): boolean {
  return !/^[A-Za-z0-9_.:@+=,\\/-]+$/u.test(command);
}

/** `echo` and `write` are `Write-Output`, and PowerShell reads all three without case. */
const POWERSHELL_OUTPUT_COMMAND = /^(?:echo|write|write-output)$/iu;

/**
 * The aliases that Windows PowerShell 5.1 and PowerShell 7 both have on Windows.
 * PowerShell reads an alias before it looks for a program.
 */
const POWERSHELL_ALIAS = new RegExp(
  "^(?:ac|cat|cd|chdir|clc|clear|clhy|cli|clp|clv|compare|copy|cp|cpi|cpp|cvpa|del|diff|dir|epal|epcsv|erase|fc|fhx|fl|foreach|ft|fw|gal|gc|gci"
  + "|gcm|gdr|gi|gl|gm|gmo|gp|gps|gpv|group|gsv|gu|gv|help|history|icm|iex|ii|ipal|ipcsv|ipmo|irm|iwr|kill|ls|man|md|measure|mi|mkdir|mount|move"
  + "|mp|mv|nal|ndr|ni|nmo|nv|ogv|oh|popd|ps|pushd|pwd|rd|rdr|ren|ri|rm|rmdir|rmo|rni|rnp|rp|rv|rvpa|sajb|sal|saps|sasv|scb|select|set|si|sl|sleep"
  + "|sls|sort|sp|spps|spsv|start|sv|tee|type|where)$",
  "iu",
);

/** The aliases that only 5.1 has. In 7, `curl`, `sc` and `wget` are programs. */
const POWERSHELL_FIVE_ALIAS = /^(?:curl|gwmi|iwmi|rwmi|sc|swmi|wget)$/iu;

/** `Verb-Noun` without its capitals, for the cmdlets that Windows has from the start. */
const POWERSHELL_BUILT_IN_CMDLET = new RegExp(
  "^(?:(?:convertfrom|convertto)-[a-z]+|(?:out|unblock)-file|read-host|send-mailmessage|select-(?:string|xml)|format-(?:custom|hex|list|table|wide)"
  + "|write-(?:debug|error|eventlog|host|information|progress|verbose|warning)"
  + "|(?:add|checkpoint|clear|compare|compress|copy|debug|disable|enable|enter|exit|expand|export|foreach|get|group|import|install|invoke|join"
  + "|measure|move|new|out|pop|push|receive|register|remove|rename|resolve|restart|resume|save|select|set|sort|split|start|stop|suspend|tee|test"
  + "|uninstall|unregister|update|wait|where)-(?:acl|alias|archive|childitem|cimclass|ciminstance|cimmethod|clipboard|clixml|command|computer"
  + "|computerinfo|connection|content|counter|credential|csv|culture|date|(?:engine|object)?event|eventlog|executionpolicy|expression|filehash|formatdata|guid|help"
  + "|history|host|item|itemproperty|itempropertyvalue|job|local(?:group|groupmember|user)|location|member|module|net(?:adapter|connection|firewall|ip|nat|route|tcp|udp)[a-z]*|null|object|path|printer|process|psdrive"
  + "|pssession|random|restmethod|scheduledtask[a-z]*|service|sleep|string|timespan|timezone|transcript|type|typedata|unique|uptime|variable"
  + "|webrequest|winevent|wmiobject))$",
  "iu",
);

/**
 * `Verb-Noun` without its capitals and with a verb of PowerShell: a cmdlet of
 * any module, or a program such as npm's `test-storybook`.
 */
const POWERSHELL_VERB_NAME = new RegExp(
  "^(?:add|clear|compress|copy|disable|enable|expand|export|get|import|install|invoke|join|move|new|out|register|remove|rename|resolve"
  + "|restart|set|split|start|stop|test|uninstall|unregister|update)-[a-z]+$",
  "iu",
);

/**
 * PowerShell runs a script, a cmdlet or a function itself. It builds no native
 * command line, so text escaped for one arrives changed. Any `Verb-Noun` with
 * its capitals counts. Without them only a cmdlet of Windows itself does:
 * `docker-compose` and npm's `test-storybook` are programs.
 */
function isPowerShellOwnCommand(command: string, isFive: boolean): boolean {
  return /\.ps1$/iu.test(command)
    || POWERSHELL_OUTPUT_COMMAND.test(command)
    || POWERSHELL_ALIAS.test(command)
    || (isFive && POWERSHELL_FIVE_ALIAS.test(command))
    || POWERSHELL_BUILT_IN_CMDLET.test(command)
    || /^[A-Z][A-Za-z]*-[A-Z][A-Za-z0-9]*$/u.test(command);
}

/** `-Force`, `-Level:3`, `-Confirm:$false`: the name, and the value when it is `$true` or `$false`. */
const POWERSHELL_PARAMETER = /^-([A-Za-z][A-Za-z0-9_-]*)(?::(?:(\$(?:true|false))|[A-Za-z0-9_]+))?$/i;

/**
 * Whether PowerShell must read an argument as a parameter, so it gets no
 * quotes: a cmdlet or a script reads a quoted `"-Force"` as a value and never
 * sets the switch.
 * - The words of an output command are text. Without quotes, `-v` is the start
 *   of `-Verbose` and the command fails. Only the full name of one of the two
 *   parameters of `Write-Output` is a parameter there.
 * - `$true` and `$false` are for PowerShell's own command. A program would get
 *   `-Confirm:False`.
 * - The other parameters are for each command, because a user can give each
 *   cmdlet an alias. A program gets the same text with or without the quotes.
 */
function isPowerShellParameter(command: string, isOwnCommand: boolean, arg: string): boolean {
  const [, name, switchValue] = POWERSHELL_PARAMETER.exec(arg) ?? [];
  if (!name) return false;
  if (POWERSHELL_OUTPUT_COMMAND.test(command)) {
    return /^write-output$/iu.test(command) && /^(?:InputObject|NoEnumerate)$/iu.test(name);
  }
  return !switchValue || isOwnCommand || POWERSHELL_VERB_NAME.test(command);
}

/**
 * Where Windows PowerShell 5.1 cannot carry an argument, the line hands it the
 * whole native command line, already CRT-quoted, through an environment
 * variable after the stop-parsing token: 5.1 passes `--%` text through
 * verbatim, expanding `%NAME%` once (the expanded value is not re-scanned, so
 * a `%` in the text survives). pwsh 7 re-splits `--%` text, so only 5.1 gets this.
 */
const POWERSHELL_FIVE_NATIVE_ARGS_ENV = "ADE_NATIVE_ARGS";

function commandArrayToPowerShellLine(command: readonly string[], shellPath: string | null | undefined): string {
  const [executable, ...rest] = command;
  if (executable == null) return "";
  const isFive = isWindowsPowerShellFive(shellPath);
  const isOwnCommand = isPowerShellOwnCommand(executable, isFive);
  const mode: PowerShellNativeArgMode = isOwnCommand
    ? "standard"
    : isFive
    ? "legacy-five"
    : /\.(?:cmd|bat)$/iu.test(executable) ? "legacy-pwsh" : "standard";
  const head = needsPowerShellCallOperator(executable)
    ? `& ${quotePowerShellArg(executable, mode)}`
    : executable;
  if (mode === "legacy-five" && rest.some((arg) => arg.length > 0 && powerShellLegacyNativeValue(arg, mode) == null)) {
    const nativeArgs = rest.map(quoteCrtCommandLineArg).join(" ");
    return `$env:${POWERSHELL_FIVE_NATIVE_ARGS_ENV} = ${quotePowerShellArg(nativeArgs, "standard")}; ${head} --% %${POWERSHELL_FIVE_NATIVE_ARGS_ENV}%`;
  }
  return [head, ...rest.map((arg) => isPowerShellParameter(executable, isOwnCommand, arg) ? arg : quotePowerShellArg(arg, mode))].join(" ");
}

/**
 * cmd.exe expands `%NAME%` before the callee sees argv and offers no escape for
 * `%` inside a quoted argument — `%%` and `%^` both survive literally there, so
 * neither can suppress the expansion. Newlines cannot be represented on a cmd
 * command line at all. cmd is ADE's last-resort shell, reached only when both
 * powershell.exe and pwsh.exe fail to spawn, and callers keep user prompts off
 * the command line for exactly this reason; what remains is quoted to CRT rules
 * so at least spaces, quotes and backslashes survive.
 */
function commandArrayToCmdLine(command: readonly string[]): string {
  return command.map((arg) => {
    const flat = arg.replace(/[\r\n]/gu, " ");
    // Unquoted, `a&b` runs `b`: cmd's operators are literal only inside quotes.
    return quoteWindowsArg(flat, /[&|<>^()]/u.test(flat));
  }).join(" ");
}

/**
 * A line typed or pasted at bash or zsh is an interactive one, where `!`
 * recalls history inside double quotes, and after a `\'` inside `$'…'`. The
 * terminal acts on a control character (Ctrl+C, Escape) before any quoting
 * counts, so each is written as its bytes.
 */
function quoteTypedPosixArg(arg: string): string {
  if (CONTROL_CHARACTER.test(arg)) {
    return quoteAnsiCArg(arg).replace(/[!\p{Cc}]/gu, (char) =>
      [...new TextEncoder().encode(char)].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join(""));
  }
  return arg.includes("!") ? `'${arg.replace(/'/gu, "'\\''")}'` : quoteShellArg(arg, { platform: "linux" });
}

/**
 * What a typed cmd.exe line cannot carry as written: `%NAME%` expands even
 * inside quotes, and nothing on an interactive cmd line escapes it there.
 */
export function cmdLineCannotCarryArg(arg: string): boolean {
  return arg.includes("%");
}

/**
 * Render an argv array as a command line for one specific native Windows shell.
 * Use this at the point the line is written into a terminal, where the receiving
 * shell is known — never against a platform constant.
 */
export function commandArrayToWindowsShellLine(
  command: readonly string[],
  target: WindowsShellLineTarget,
): string {
  if (!command.length) return "";
  if (target.kind === "cmd") return commandArrayToCmdLine(command);
  if (target.kind === "git-bash") return command.map(quoteTypedPosixArg).join(" ");
  return commandArrayToPowerShellLine(command, target.shellPath);
}

/**
 * A startup command is ADE's canonical POSIX rendering of a launch: it is what
 * gets persisted, displayed, and — on macOS — handed to `/bin/bash -lc`, whose
 * quoting rules it matches. This recovers the argv behind such a line so a
 * caller can spawn it directly instead of typing it at a shell whose rules it
 * does not match.
 *
 * The line is only accepted when re-rendering the recovered argv reproduces it
 * byte for byte. That makes the recovery lossless by construction and rejects
 * anything that is not plain argv — pipelines, redirections, `&&` chains — as
 * well as any line a producer emitted under some other quoting ruleset, rather
 * than silently mis-splitting it.
 */
export type CanonicalCommandLineLaunch = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};

const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/u;

export function resolveCanonicalCommandLineLaunch(commandLine: string): CanonicalCommandLineLaunch | null {
  const trimmed = commandLine.trim();
  if (!trimmed) return null;

  let parsed: string[];
  try {
    parsed = parseCommandLine(trimmed, { platform: "linux" });
  } catch {
    return null;
  }

  // A POSIX line may open with `NAME=value` assignments that scope environment
  // to the command. Those are shell syntax, not argv, so lift them out.
  const env: Record<string, string> = {};
  let index = 0;
  while (index < parsed.length) {
    const match = ENV_ASSIGNMENT.exec(parsed[index]!);
    if (!match) break;
    env[match[1]!] = match[2]!;
    index += 1;
  }
  const argv = parsed.slice(index);
  const executable = argv[0];
  if (!executable) return null;

  const rendered = [
    ...Object.entries(env).map(([key, value]) => `${key}=${quoteShellArg(value, { platform: "linux" })}`),
    commandArrayToLine(argv, { platform: "linux" }),
  ].join(" ");
  if (rendered !== trimmed) return null;

  return {
    command: executable,
    args: argv.slice(1),
    ...(Object.keys(env).length ? { env } : {}),
  };
}

/** Parse a shell-like command line into an array of arguments. */
export function parseCommandLine(input: string, options: { platform?: ShellPlatform } = {}): string[] {
  if (isWindowsPlatform(options.platform)) return parseWindowsCommandLine(input);

  const out: string[] = [];
  let current = "";
  let currentStarted = false;
  let quote: "\"" | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (escaped) {
      current += ch;
      currentStarted = true;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }

    if (quote === "\"") {
      if (ch === "\"") {
        quote = null;
      } else if (ch === "\\") {
        const next = input[i + 1];
        if (next == null) current += "\\";
        else {
          i += 1;
          current += next;
        }
        currentStarted = true;
      } else {
        current += ch;
        currentStarted = true;
      }
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      currentStarted = true;
      continue;
    }
    // ANSI-C quoting. quoteShellArg emits this for any argument containing a
    // control character, so a parser that cannot read it back cannot round-trip
    // the very arguments — multi-line prompts — that most need recovering.
    if (ch === "$" && input[i + 1] === "'") {
      const decoded = parseAnsiCQuoted(input, i + 2);
      current += decoded.value;
      currentStarted = true;
      i = decoded.end;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      currentStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (currentStarted) {
        out.push(current);
        current = "";
        currentStarted = false;
      }
      continue;
    }
    current += ch;
    currentStarted = true;
  }

  if (escaped) current += "\\";
  if (quote != null) throw new Error("Unclosed quote in command line");
  if (currentStarted) out.push(current);
  return out;
}

const ANSI_C_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  f: "\f",
  a: "\u0007",
  b: "\b",
  e: "\u001b",
  "0": "\0",
};

/** Decode a `$'…'` body starting at `start`; returns the index of its closing quote. */
function parseAnsiCQuoted(input: string, start: number): { value: string; end: number } {
  let value = "";
  let index = start;
  while (index < input.length) {
    const ch = input[index]!;
    if (ch === "\\") {
      const next = input[index + 1];
      if (next == null) {
        value += "\\";
        index += 1;
        continue;
      }
      value += ANSI_C_ESCAPES[next] ?? next;
      index += 2;
      continue;
    }
    if (ch === "'") return { value, end: index };
    value += ch;
    index += 1;
  }
  throw new Error("Unclosed quote in command line");
}

function parseWindowsCommandLine(input: string): string[] {
  const out: string[] = [];
  let current = "";
  let currentStarted = false;
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (ch === "\\") {
      let end = i;
      while (input[end] === "\\") end += 1;
      const count = end - i;
      if (input[end] === "\"") {
        current += "\\".repeat(Math.floor(count / 2));
        currentStarted = true;
        if (count % 2 === 0) {
          if (inQuotes && input[end + 1] === "\"") {
            current += "\"";
            i = end + 1;
          } else {
            inQuotes = !inQuotes;
            i = end;
          }
        } else {
          current += "\"";
          i = end;
        }
      } else {
        current += "\\".repeat(count);
        currentStarted = true;
        i = end - 1;
      }
      continue;
    }

    if (ch === "\"") {
      if (inQuotes && input[i + 1] === "\"") {
        current += "\"";
        i += 1;
      } else {
        inQuotes = !inQuotes;
        currentStarted = true;
      }
      continue;
    }

    if (!inQuotes && /\s/.test(ch)) {
      if (currentStarted) {
        out.push(current);
        current = "";
        currentStarted = false;
      }
      continue;
    }

    current += ch;
    currentStarted = true;
  }

  if (inQuotes) throw new Error("Unclosed quote in command line");
  if (currentStarted) out.push(current);
  return out;
}
