/**
 * How each shell splits a command line into commands and words. PowerShell and
 * `cmd.exe` read quotes, separators and options in other ways than a POSIX
 * shell. A line that this file cannot split the way the shell does is refused
 * (null), so `readOnlyShellCommand.ts` judges only words the shell really sees.
 */

import { ADE_CLI_COMMAND_NAMES, ADE_CLI_NAME_SOURCE } from "../../../shared/cliCommandNames";
import { ENV_NAME_PREFIX_SOURCE } from "../../../shared/envAliases";

export type ReadOnlyShellDialect = "bash" | "powershell";

/** Null-device targets a redirection may name. */
const NULL_TARGETS: Readonly<Record<ReadOnlyShellDialect, ReadonlySet<string>>> = {
  bash: new Set(["/dev/null"]),
  // `NUL` is a file name on a POSIX host, also in PowerShell.
  powershell: new Set(["$null"]),
};
/** Programs that move the folder the next command runs in. */
export const FOLDER_PROGRAMS: ReadonlySet<string> = new Set(["cd", "set-location", "sl", "chdir"]);

/**
 * One word of a command. `unsafe` marks a word the shell would rewrite before
 * the program sees it, so its text cannot be judged: a `$` expansion outside
 * single quotes, or a glob (`*`, `?`, `[`). A glob could expand to a file named
 * `-delete`, or to `.ade/secrets/...` past a guard that reads the literal
 * path. Bash expands only unquoted globs; PowerShell readers expand wildcards
 * in quoted paths too, so there every glob character counts.
 *
 * zsh can also expand `^` and `#` (option `EXTENDED_GLOB`), but `HEAD^` and
 * `a#b` are plain words when no file has a matching name. `globStart` is the
 * text that such a name starts with, for a look at the disk.
 *
 * `splits`: a `$` is outside quotes. A POSIX shell cuts such a value at each space,
 * and an empty one leaves no word.
 * `cut`: how many letters come before its first quote or `\` that is not at the
 * start. The name of a variable ends there (`"$DAEX_CLI_BIN"_DIR`).
 */
export type Word = { text: string; unsafe: boolean; globStart?: string; splits?: boolean; cut?: number };
/** One command; `piped` when a `|` feeds it, `joined` when the one before it decides whether it runs, `called` when PowerShell's `&` runs it. */
export type Segment = Word[] & { piped?: boolean; joined?: "&&" | "||"; called?: boolean };
/** Longer than any read a person or an agent writes, and short enough for every pattern in this file and in `readOnlyShellCommand.ts`. */
const MAX_COMMAND_LENGTH = 8_000;

/**
 * A word that PowerShell does not hand to a program as it reads: Windows
 * PowerShell drops an empty one and leaves a `"` or an ending `\` to break the
 * quotes around it (`'a" --output=x "'` is three arguments), and every version
 * cuts a parameter at some dots and colons (`-M./x`, `a,-M:x`, `-S:-M:x`), one
 * after a parameter that ends with a colon too (`-S: -M:x`).
 */
const POWERSHELL_RESPLIT_WORD = /^$|"|\s.*\\$|(^|[,:])-[^-.:][^.:]*\.|,-[^:]*:|^-[^:]*:-[^:]*:|^-.*:$/s;

/**
 * Splits a command into its commands' words, honoring quotes. Returns null
 * for any construct this check refuses outright.
 */
export function splitCommand(command: string, dialect: ReadOnlyShellDialect): Segment[] | null {
  if (command.length > MAX_COMMAND_LENGTH) return null;
  // The system ends a program's argument at a NUL, and a log or a card does not show the other control characters.
  if (/[^\P{Cc}\t\r\n]/u.test(command)) return null;
  // Substitution and backticks are refused anywhere, quoted or not: the
  // check never tries to judge what a nested command would do.
  if (/`|\$\(|\$\{[^}]*[=:]/.test(command)) return null;
  // `$'-delete'` and `$"..."` are quoting forms this check does not parse.
  if (/\$['"]/.test(command)) return null;
  // bash keeps a return in the word: `find . -not -name x\recho -delete`.
  if (dialect === "bash" && command.includes("\r")) return null;
  // PowerShell also reads curly quotes as quotes, long dashes as dashes and more
  // characters as spaces, starts a here-string with `@'`, puts a variable's items
  // in place of `@name`, and ends quoting after `--%`.
  if (dialect === "powershell" && /@[({'"]|(^|[\s,;|&])@|--%|[\u2013-\u201e\u0085\u180e]|[^\S \t\r\n]/.test(command)) return null;

  const segments: Segment[] = [];
  let words: Segment = [];
  let piped = false;
  let joined: Segment["joined"];
  let word = "";
  let wordStarted = false;
  let wordUnsafe = false;
  let wordQuoted = false;
  let wordSplits = false;
  let wordCut: number | undefined;
  let wordGlobStart: string | undefined;
  // Where zsh's `x~y` (x, but not y) can start; it is a glob only next to a `^` or `#`.
  let wordTilde = Infinity;
  let wordList = false;
  let quote: "'" | '"' | null = null;
  // A redirection's target is the next word; it must name the null device.
  let pendingRedirect = false;

  const cutWord = (): void => {
    if (word) wordCut ??= word.length;
  };
  const endWord = (): boolean => {
    if (!wordStarted) return true;
    if (pendingRedirect) {
      // To PowerShell `'$null'` is a file with that name.
      if (!NULL_TARGETS[dialect].has(word) || (dialect === "powershell" && wordQuoted)) return false;
      pendingRedirect = false;
    } else {
      if (dialect === "powershell" && POWERSHELL_RESPLIT_WORD.test(word)) return false;
      // After a `--`, PowerShell cuts `-M:x` too.
      if (dialect === "powershell" && /^-.*:/s.test(word) && words.some((before) => before.text === "--")) return false;
      // `cd '~/x'` looks for a folder named `~`.
      if (dialect === "bash" && wordQuoted && word.startsWith("~") && FOLDER_PROGRAMS.has(words[0]?.text ?? "")) return false;
      words.push({ text: word, unsafe: wordUnsafe, splits: wordSplits, cut: wordCut, ...(wordGlobStart === undefined ? {} : { globStart: wordGlobStart.slice(0, wordTilde) }) });
    }
    word = "";
    wordStarted = false;
    wordUnsafe = false;
    wordQuoted = false;
    wordSplits = false;
    wordCut = undefined;
    wordGlobStart = undefined;
    wordTilde = Infinity;
    wordList = false;
    return true;
  };
  // PowerShell gives a program a comma list as its source text and cuts that at
  // each space, quoted or not: `a,"b --output=x"` is `a,"b` and `--output=x"`.
  // Only a cmdlet (`Select-Object Name, Length`) gets the items.
  const listIsCut = (): boolean => dialect === "powershell" && !/^[a-z]+-[a-z]+$/i.test(words[0]?.text ?? "");
  const endSegment = (): boolean => {
    if (!endWord() || pendingRedirect) return false;
    if (words.length === 0) return false;
    // After a comma, PowerShell reads the next line as more of the same command.
    if (dialect === "powershell" && words[words.length - 1]!.text.endsWith(",")) return false;
    if (piped) words.piped = true;
    if (joined) words.joined = joined;
    piped = false;
    joined = undefined;
    segments.push(words);
    words = [];
    return true;
  };

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    if (quote) {
      if (char === quote) {
        if (dialect === "powershell") {
          // A doubled quote is one quote character of the text.
          if (command[i + 1] === quote) {
            word += quote;
            i += 1;
            continue;
          }
          // The end of a quote can end the word: `'a'--output=x` is two words, and `'a'#` starts a comment.
          if (!/^[ \t\r\n;|&]?$/.test(command[i + 1] ?? "")) return null;
        } else if (quote === "'" && command[i + 1] === "'") {
          // zsh with `RC_QUOTES` reads `''` here as one quote character of the text.
          return null;
        }
        cutWord();
        quote = null;
      }
      // Inside bash double quotes a backslash escapes only `$`, a backtick, `"`, `\` and a newline (which it removes).
      else if (char === "\\" && quote === '"' && dialect === "bash" && /[$`"\\\n]/.test(command[i + 1] ?? "")) {
        cutWord();
        i += 1;
        if (command[i] !== "\n") word += command[i];
      }
      else {
        if (char === "$" && quote === '"') wordUnsafe = true;
        if (dialect === "powershell" && (char === "*" || char === "?" || char === "[")) wordUnsafe = true;
        word += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      // `.'x'` is PowerShell's dot operator and a string.
      if (dialect === "powershell" && word.endsWith(".")) return null;
      if (wordList && listIsCut()) return null;
      cutWord();
      quote = char;
      wordStarted = true;
      wordQuoted = true;
      continue;
    }
    if (char === "\\" && dialect === "bash") {
      if (i + 1 >= command.length) return null;
      const next = command[++i]!;
      cutWord();
      if (next === "\n") {
        // zsh reads `1\<newline>>x` as an argument and a redirection.
        if (wordStarted) wordQuoted = true;
        continue;
      }
      word += next;
      wordStarted = true;
      wordQuoted = true;
      continue;
    }
    if (char === " " || char === "\t") {
      if (!endWord()) return null;
      continue;
    }
    if (char === "\n" || char === "\r" || char === ";") {
      if (char === "\r" && command[i + 1] === "\n") i += 1;
      if (words.length === 0 && !wordStarted) continue;
      if (!endSegment()) return null;
      continue;
    }
    if (char === "|") {
      const or = command[i + 1] === "|";
      if (or) i += 1;
      if (!endSegment()) return null;
      if (or) joined = "||";
      else piped = true;
      continue;
    }
    if (char === "&") {
      if (command[i + 1] === "&") {
        i += 1;
        if (!endSegment()) return null;
        joined = "&&";
        continue;
      }
      // PowerShell's call operator, `& "$env:DAEX_CLI_PATH" linear issue`.
      if (dialect === "powershell" && words.length === 0 && !wordStarted) {
        words.called = true;
        continue;
      }
      return null; // a background job
    }
    if (char === ">") {
      // `>`, `>>`, `2>`, `2>&1`, PowerShell's `*>`: the word so far may be a stream. A quoted `"1">x` is an argument.
      if (wordStarted && (wordQuoted || !(dialect === "powershell" ? /^[1-6*]$/ : /^[0-9]$/).test(word))) return null;
      word = "";
      wordStarted = false;
      wordUnsafe = false;
      const appends = command[i + 1] === ">";
      if (appends) i += 1;
      if (command[i + 1] === "&") {
        const fd = command[i + 2];
        // `>&1file` writes `1file`, and zsh's `>>&1` writes `1`.
        if (appends || (fd !== "1" && fd !== "2") || !/^[ \t\r\n;|&]?$/.test(command[i + 3] ?? "")) return null;
        i += 2;
        continue;
      }
      pendingRedirect = true;
      continue;
    }
    if (char === "<" || char === "(" || char === ")" || char === "{" || char === "}") return null;
    // `]--output=x` is two words to PowerShell.
    if (char === "]" && dialect === "powershell") return null;
    // `#` starting a word opens a comment, and a quote inside it would hide
    // the lines after it from this parser while the shell runs them.
    if (char === "#" && (!wordStarted || (dialect === "powershell" && word.endsWith(",")))) return null;
    if (char === "$") wordUnsafe = wordSplits = true;
    if (char === "*" || char === "?" || char === "[") wordUnsafe = true;
    if (char === "~" && wordStarted) wordTilde = Math.min(wordTilde, word.length);
    // `ab#c` is an `a`, any number of `b`, and a `c`.
    if (dialect === "bash" && (char === "^" || char === "#")) wordGlobStart ??= char === "^" ? word : word.replace(/.$/su, "");
    if (char === ",") {
      if (listIsCut() && (!wordStarted || !/^[^\s;|&]/.test(command[i + 1] ?? ""))) return null;
      wordList = true;
    }
    word += char;
    wordStarted = true;
  }
  if (quote) return null;
  if (words.length === 0 && !wordStarted && !pendingRedirect) {
    return segments.length > 0 ? segments : null;
  }
  if (!endSegment()) return null;
  return segments;
}

/** `cmd.exe` expands no `$`. The mark on a program that starts with one only lets `programName` know the CLI of a line for another shell. */
const wordForCmd = (text: string, index: number): Word => ({ text, unsafe: index === 0 && text.startsWith("$") });

/** `2>&1`: it writes no file. */
const STREAM_REDIRECT = /[12]?>&[12](?=[\s&|;]|$)/g;

/**
 * How `cmd.exe` may split a line: `'` quotes nothing, `^` goes away, and `;`
 * separates no commands: it is one more word (`uniq a ;` writes the file `;`). An agent that escapes the line's quotes (`\"`) ends them
 * early there, so no quote counts, and each word is judged on its own. Null
 * when the line writes a file, or may name a variable that `cmd.exe` replaces
 * (`%GITHUB_TOKEN%`, and also git's `%h%x09`).
 */
export function splitForCmd(command: string): Segment[] | null {
  if (/%[^%\s:]+(:([~*][^%]*|[^%]*=[^%]*)?)?%|\^[\r\n]/.test(command)) return null;
  const line = command.replace(/["'^]/g, "").replace(STREAM_REDIRECT, " ").replace(/;/g, " ; ");
  if (/[<>]/.test(line)) return null;
  return line.split(/[&|\r\n]+/).filter((part) => part.trim()).map((part) => {
    const words: Segment = part.trim().split(/\s+/).map(wordForCmd);
    // The rest of a `cd` line is the folder's name.
    return FOLDER_PROGRAMS.has(programName(words[0]) ?? "") ? words.slice(0, 2) : words;
  });
}

/**
 * A line as `bash.exe` of Git for Windows gets it from a program that is not one
 * of its own: it reads two `\` as one. The program that starts it doubles the
 * ones before a `"` and at the end, so these stay.
 */
export function lineForGitBash(command: string): string {
  return command.replace(/\\+/g, (run, at: number) => (/[^"]/.test(command[at + run.length] ?? "") ? "\\".repeat(Math.ceil(run.length / 2)) : run));
}

/**
 * How a Windows program splits its line: a `"` quotes, and so does a `'` for the
 * programs of Git for Windows. Before a `"`, two `\` are one, and a single one
 * makes the `"` a letter.
 */
function splitArguments(line: string, quotes: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    let end = i;
    while (line[end] === "\\") end += 1;
    if (end > i) {
      const length = end - i;
      const halved = line[end] === '"' && quote !== "'";
      word = (word ?? "") + (halved ? "\\".repeat(length >> 1) + (length % 2 ? '"' : "") : line.slice(i, end));
      i = halved && length % 2 ? end : end - 1;
      continue;
    }
    const char = line[i]!;
    if (quote ? char === quote : quotes.includes(char)) {
      quote = quote ? "" : char;
      word ??= "";
    } else if (!quote && (char === " " || char === "\t")) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? "") + char;
  }
  return word === undefined ? words : [...words, word];
}

/**
 * The names that a program can get from `cmd.exe`, for looks at the disk: a `'`
 * can be a part of the name (`'docs'`), and a `^` outside quotes only keeps the
 * next letter. One reading for each way to split the line, also for an agent
 * that escapes the line's quotes, so that they group nothing.
 */
export function argumentsFromCmd(command: string): Segment[][] {
  const text = command.replace(STREAM_REDIRECT, " ");
  const lines = [""];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    let char = text[i]!;
    if (char === '"') quoted = !quoted;
    else if (char === "^" && !quoted) char = text[i += 1] ?? "";
    else if (/[\r\n]/.test(char) || (!quoted && /[&|]/.test(char))) {
      lines.push("");
      continue;
    }
    lines[lines.length - 1] += char;
  }
  const read = (quotes: string, escaped: boolean): Segment[] => lines.filter((line) => line.trim()).map((line) => {
    const words: Segment = splitArguments(escaped ? line.replace(/"/g, "") : line, quotes).map(wordForCmd);
    // The rest of a `cd` line is the folder's name.
    const folder = /^\s*\S+[\s,;=]+(.*?)\s*$/s.exec(line)?.[1]?.replace(/"/g, "");
    return FOLDER_PROGRAMS.has(programName(words[0]) ?? "") && folder ? [words[0]!, { text: folder, unsafe: false }] : words;
  });
  return ['"', "\"'"].flatMap((quotes) => [false, true].map((escaped) => read(quotes, escaped)));
}

const cliVariable = (name: string): string => String.raw`\$(?:(?:env:)?${ENV_NAME_PREFIX_SOURCE}_CLI_${name}|\{(?:env:)?${ENV_NAME_PREFIX_SOURCE}_CLI_${name}\})`;
/**
 * The CLI in a shell's spelling: its path variable (`$DAEX_CLI_PATH`, `${env:DAEX_CLI_PATH}`)
 * or its name under the bin-dir variable (`$DAEX_CLI_BIN_DIR/daex.cmd`), each with either variable name.
 */
const CLI_VARIABLE_COMMAND = new RegExp(String.raw`^(${cliVariable("PATH")}$|${cliVariable("BIN_DIR")}(?=[\\/]${ADE_CLI_NAME_SOURCE}(\.cmd|\.exe|\.ps1)?$))`, "i");
const POSIX_CLI_VARIABLE = new RegExp(String.raw`^\$(${ENV_NAME_PREFIX_SOURCE}_CLI_(PATH|BIN_DIR)|\{${ENV_NAME_PREFIX_SOURCE}_CLI_(PATH|BIN_DIR)\})(?=[\\/]|$)`);

/**
 * Whether the shell puts a value in the place of the variable that a word starts
 * with. In single quotes or after a `\` the `$` is a letter in the name of a file,
 * and a quote ends the variable's name early: `$env:DAEX_CLI_BIN"_DIR/daex"` starts
 * `_DIR/daex` of the project in PowerShell too.
 */
function expandsVariable(word: Word, variable: RegExp): boolean {
  const name = variable.exec(word.text)?.[0];
  return word.unsafe && name !== undefined && (word.cut ?? Infinity) >= name.length;
}

/**
 * Whether a POSIX shell puts a path in the place of a first word that
 * `programName` takes for the CLI. It has no `$daex_cli_path` and no
 * `$env:DAEX_CLI_PATH`, so there the next word is the program. Without quotes
 * that also happens to `$DAEX_CLI_PATH` when it is not set, and a value with a
 * space starts what comes before the space.
 */
export function posixShellRunsCli(first: Word): boolean {
  return !first.splits && expandsVariable(first, POSIX_CLI_VARIABLE);
}

/**
 * The program a command's first word names, or null when this check cannot
 * trust it. A bare name (`ls`, `ade.cmd`) and ADE's own CLI variables
 * (`$DAEX_CLI_PATH`, `$ADE_CLI_PATH`) are trusted; any other path is not, since `./scripts/ls`
 * can do anything. `trustedPath` admits the absolute paths it matches (a
 * provider's `/bin/zsh -lc` wrapper).
 */
export function programName(word: Word | undefined, trustedPath?: RegExp): string | null {
  if (!word) return null;
  const raw = word.text;
  if (expandsVariable(word, CLI_VARIABLE_COMMAND)) return "ade";
  if (word.unsafe) return null;
  if (/[\\/]/.test(raw) && !trustedPath?.test(raw)) return null;
  const base = raw.split(/[\\/]/).pop() ?? raw;
  const name = base.replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
  // `daex` and its alias `ade` are one CLI: both are judged, and matched in `programs`, as `ade`.
  return (ADE_CLI_COMMAND_NAMES as readonly string[]).includes(name) ? "ade" : name;
}

/**
 * Whether PowerShell may run something else for a line that starts with a
 * variable. `& $env:DAEX_CLI_PATH issue view` runs the CLI, but `$DAEX_CLI_PATH`
 * is a variable of the script, which a cmdlet before it can set. Without the
 * `&` the line is an expression: `$env:DAEX_CLI_PATH = node x.js` runs `node`.
 * Only a plain word after the variable is safe there, as a syntax error (the
 * line is for bash, `"$DAEX_CLI_PATH" linear issue`). In single quotes PowerShell
 * expands nothing, so there the `&` starts a file with that name.
 */
export function powerShellMayRunOther(words: Segment): boolean {
  const first = words[0]?.text ?? "";
  if (!first.startsWith("$")) return false;
  return words.called ? !words[0]!.unsafe || !/^\$\{?env:/i.test(first) : !/^[a-z]/i.test(words[1]?.text ?? "");
}
