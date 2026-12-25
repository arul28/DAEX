/**
 * Whether a shell command only reads.
 *
 * Plan mode and side chats are read-only, and both still need the agent to
 * look things up from a shell: `git log`, `rg`, and above all DAEX's own
 * reads, such as `daex linear issue ADE-296 --text` (or the `ade` alias) for
 * the issue the chat was started on. A command passes only when every part of it is a reader
 * from the lists below, so a wrong answer can only refuse a read, never let a
 * write through.
 *
 * What passes: one or more commands joined by `|`, `&&`, `||`, `;` or a
 * newline, each a known reader with no option that writes or runs something,
 * plus `cd`. Output may go to the null device (`2>&1`, `2>/dev/null`,
 * `>$null`). What never passes: command substitution, backticks,
 * subshells and groups, background jobs, here-docs, input redirection, a
 * redirection to a file, an environment assignment in front of a command,
 * and, for PowerShell, script blocks and `(...)` expressions.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ADE_CLI_COMMAND_NAMES, ADE_CLI_NAME_SOURCE } from "../../../shared/cliCommandNames";
import { ENV_NAME_PREFIX_SOURCE } from "../../../shared/envAliases";
import {
  ADE_ALPHA_HOME_NAME,
  ADE_DIR_NAME,
  ADE_DIR_NAME_PATTERN,
  LEGACY_ADE_ALPHA_HOME_NAME,
  LEGACY_ADE_DIR_NAME,
} from "../../../shared/adeDirNames";
import { argvAlwaysShowsHelp } from "../../../../../ade-cli/src/cliHelpFlag";
import { looksLikeSocketPathOverride } from "../../../../../ade-cli/src/lib/cliGlobalArgs";
import { isPathInside } from "../shared/pathCompare";

export type ReadOnlyShellDialect = "bash" | "powershell";

/**
 * Narrows a check to commands whose every program is in `programs` (and still
 * reads). Codex uses it to leave its sandbox only for the programs that need
 * to (`ade`, `gh`), never for a read the sandbox itself refused.
 *
 * `cwd` is the folder the command runs in, when the caller knows it. A lane's
 * checkout is inside DAEX's data folder, so `cat ../../secrets/x` reads that
 * data and names no part of it. `root` is the chat's own folder (`cwd` when it
 * is left out): a `git diff` of two folders stays below it. A caller that
 * cannot say where its shell is now gives the chat's folder as `startsIn`: the
 * same checks use it, but a `git diff` of two operands must also name a
 * revision, because a folder it cannot see may hold both.
 */
export type ReadOnlyShellOptions = { programs?: ReadonlySet<string>; cwd?: string; root?: string; startsIn?: string };

/**
 * The folder of a call that names its own, for a tool that starts a new shell
 * each time. Null when its text does not say which folder that is: `~/x`, or a
 * `..`, which after a link goes somewhere else.
 */
export function folderOfCall(root: string, named: string): ReadOnlyShellOptions | null {
  if (/^~|(^|[\\/])\.\.([\\/]|$)/.test(named)) return null;
  return { cwd: path.resolve(root, named), root };
}

/** Programs that only read (their writing options are refused separately). */
const READ_ONLY_PROGRAMS: ReadonlySet<string> = new Set([
  "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "pwd", "echo", "which", "where",
  "stat", "tree", "du", "df", "find", "sort", "uniq", "cut", "jq", "date", "basename",
  "dirname", "realpath", "nl", "cd", "true", "whoami", "uname", "strings",
]);

/** PowerShell readers and their read-only aliases, lowercased. */
const POWERSHELL_READ_ONLY_PROGRAMS: ReadonlySet<string> = new Set([
  "get-content", "gc", "type", "get-childitem", "gci", "dir", "select-string", "sls",
  "get-location", "gl", "set-location", "sl", "chdir", "test-path", "get-item", "gi",
  "resolve-path", "rvpa", "get-command", "gcm", "measure-object", "measure", "select-object", "select",
  "sort-object", "format-table", "ft", "format-list", "fl", "write-output", "write-host",
  "out-string", "get-date",
]);

/** Git subcommands that only read. */
const READ_ONLY_GIT: ReadonlySet<string> = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "grep",
  "merge-base", "cat-file", "ls-tree", "rev-list", "whatchanged",
]);
/** Git subcommands that read when given only these options (or none). */
const GIT_READ_ONLY_WITH_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  branch: new Set(["--show-current", "--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--no-color"]),
  remote: new Set(["-v", "--verbose"]),
  worktree: new Set(["list", "--porcelain", "-v"]),
  stash: new Set(["list", "show", "-p", "--stat"]),
  reflog: new Set(["show", "-n", "--oneline"]),
  tag: new Set(["--list", "-l", "-n"]),
};
/**
 * Git subcommands whose bare form writes: `git stash` is `git stash push`.
 * They read only with one of these as their first word.
 */
const GIT_READ_ONLY_FIRST_WORD: Readonly<Record<string, ReadonlySet<string>>> = {
  stash: new Set(["list", "show"]),
  worktree: new Set(["list"]),
};
/** Git options that run another program or change config for the call. */
const GIT_RUNNING_OPTIONS = /^(-[^-]*O|-c|--ext(?!e)|--exec|--upload-pack|--receive-pack|--config-env)/;

/** `gh` reads: `<group> <verb>`. `gh api` is a read only without a body or method. */
const READ_ONLY_GH: ReadonlySet<string> = new Set([
  "issue view", "issue list", "issue status", "pr view", "pr list", "pr checks", "pr diff", "pr status",
  "repo view", "run view", "run list", "auth status", "release list", "release view", "search issues",
  "search prs", "search repos", "search code",
]);
/** `gh pr view --web` starts the browser. `gh run list -w` names a workflow. */
const GH_BROWSER_OPTIONS = /^(-[^-]*w|--web(=|$))/;
const GH_API_WRITING_OPTIONS = /^(-[^-]*[XfF]|--method|--field|--raw-field|--input)/;

/**
 * ADE CLI reads: `<group> <verb>` (`<group> <sub> <verb>` for `github`).
 * A help request is a read too, where the CLI itself reads it as help
 * (`argvAlwaysShowsHelp`). Anything not listed (comment, set-state, create,
 * send, run, ...) is refused.
 */
const READ_ONLY_ADE: ReadonlySet<string> = new Set([
  "linear issue", "linear issues", "linear issue-comments", "linear picker-data", "linear inbox",
  "issue list", "issue view",
  "github issue list", "github issue view",
  "jira status", "jira projects", "jira list", "jira issue",
  "prs list", "prs show", "prs checks", "prs view", "prs comments", "prs status",
  "lanes list", "lanes show",
  "git status", "git log", "git diff",
  "diff changes", "diff file", "diff patch",
  "files tree", "files read", "files search",
  "history list", "history show", "history commits",
  "chat list", "chat show", "chat read", "chat transcript",
  "session show",
  "operations status",
  "skill list", "skill show",
  "machines list", "machines show",
  "projects list",
  "usage limits", "usage snapshot", "usage stats",
  "models catalog", "models sheet",
  "settings find",
  "integrations status",
  "mcp servers", "mcp status",
  "archive list", "archive summary",
  "automations list", "automations runs",
  "tests list", "tests runs", "tests logs",
  "proof status", "proof list",
  "work-tools state",
  "terminal list", "terminal read",
  "actions list", "actions describe", "actions status",
  "sync status",
  "brain status",
  "auth status",
  "passwords list", "passwords status",
  "secrets list",
]);
/** ADE commands that read whatever follows them (`ade search "x"`, `ade help linear`). */
const ADE_READ_ANY_ARGS: ReadonlySet<string> = new Set(["help", "search"]);
/** ADE commands that read only on their own (`ade devices`, not `ade devices use ...`). */
const ADE_READ_BARE: ReadonlySet<string> = new Set(["status", "doctor", "health", "devices"]);
/** Groups that take a second word (`github issue`) before the verb. */
const ADE_NESTED_GROUPS: ReadonlySet<string> = new Set(["github"]);
/**
 * ADE global options that always take the next word, skipped before the
 * group. The CLI reads them there; elsewhere most families do not, so after
 * the group they are ordinary options. (`--socket` takes the next word only
 * when it reads as a socket path.)
 */
const ADE_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set(["--project-root", "--workspace-root"]);

/**
 * Options that turn a reader into a writer: `git diff --output`. `-o` is
 * refused for every program (grep's harmless `-o` included); a narrow list
 * errs toward refusing.
 */
const WRITING_OPTIONS = /^(--ou|-o)/;
/**
 * Every PowerShell cmdlet can put its output in a variable (`-OutVariable x`,
 * `-ov`, `-PipelineVariable`, and any prefix PowerShell completes), and a
 * later part of the line can run what the variable holds.
 */
const POWERSHELL_VARIABLE_OPTIONS = /^-(o|ev|errorv|wv|warningv|iv|informationv|pv|pi|p(:|$))/i;
/** PowerShell's aliases for its readers that share a name with a POSIX program. */
const POWERSHELL_READER_ALIASES: ReadonlySet<string> = new Set(["ls", "cat", "pwd", "echo", "where"]);
/**
 * The options that only change what a program reads or prints, for the programs
 * that also have options to write a file, start a program, set the clock or
 * search hidden folders. Any other option is refused, a prefix of a long one
 * included (`sort --outp=x`, `git grep --op=./x`, `grep --recur`). Claude Code
 * runs `bfs` for `find` and `ugrep` for `grep`, so an option must also only
 * read there (`find -rm` deletes, and `grep -5` walks folders).
 */
const READING_OPTIONS = {
  uniq: { short: /^-([cdDiuz]*([fsw]\d*)?|\d+)$/, long: ["count", "repeated", "all-repeated", "unique", "ignore-case", "skip-fields", "skip-chars", "check-chars", "zero-terminated"] },
  // `-Descending` and `-Unique` are PowerShell's `Sort-Object`.
  sort: {
    short: /^-([bcCdfghiMmnRrsuVz]*([kSt].*)?|[Dd]escending|[Uu]nique)$/,
    long: ["reverse", "numeric-sort", "general-numeric-sort", "human-numeric-sort", "version-sort", "month-sort", "random-sort", "sort", "unique", "key", "field-separator", "ignore-case", "ignore-leading-blanks", "ignore-nonprinting", "dictionary-order", "stable", "check", "merge", "zero-terminated", "buffer-size", "parallel", "debug"],
  },
  // `-o` writes a file, also inside a cluster, and `-R` writes one in every folder.
  tree: { short: /^-[ACDFJNQSUXacdfghilnpqrstuvxHILPT]+\d*$/, long: ["noreport", "dirsfirst", "filesfirst", "prune", "gitignore", "ignore-case", "matchdirs", "du", "si", "sort", "charset", "filelimit", "inodes", "device", "timefmt"] },
  date: { short: /^-[jnRu]*(I[a-z]*|[dr].*|v.+)?$/, long: ["date", "utc", "universal", "reference", "iso-8601", "rfc-3339", "rfc-email", "rfc-2822"] },
  // `--no-index` and `--no-exclude-standard` search files git does not track, ignored ones too.
  "git grep": {
    short: /^-[acEFGhHiIlLnpPqrvwWz]*([ABCefm].*|\d+)?$/,
    long: ["cached", "untracked", "exclude-standard", "recurse-submodules", "name-only", "files-with-matches", "files-without-match", "count", "line-number", "column", "ignore-case", "invert-match", "word-regexp", "extended-regexp", "basic-regexp", "perl-regexp", "fixed-strings", "heading", "break", "show-function", "function-context", "context", "after-context", "before-context", "max-count", "max-depth", "and", "or", "not", "all-match", "quiet", "color", "no-color", "text", "null", "full-name", "threads"],
  },
  // Tests, and actions that only print. A number is a value (`-mtime -1`, `-size -10k`).
  find: {
    short: /^-(H|L|P|E|X|x|s|\d+[a-zA-Z]*|a|and|o|or|not|true|false|name|iname|path|ipath|wholename|iwholename|regex|iregex|regextype|lname|ilname|type|xtype|size|empty|newer([aBcm][aBcmt])?|[acmB](newer|time|min)|user|group|uid|gid|nouser|nogroup|perm|links|inum|samefile|readable|writable|executable|fstype|maxdepth|mindepth|depth|d|mount|xdev|prune|quit|print|print0|printf|ls|follow|daystart|noleaf)$/,
    long: [],
  },
  // Not here: `--pre`, `--hostname-bin` and `-z` start a program, `--hidden`, `-.`, `-L` and `--ignore-file`
  // can open the data folder, `-a`, `-E` and `--null-data` print a process's environment, `--trace` prints a `-f` file.
  rg: {
    short: /^-[0bcFhHiIlnNopPqsSuUvwx]*([ABCdefgjmMrtT].*)?$/s,
    long: ["after-context", "before-context", "context", "context-separator", "field-match-separator", "field-context-separator", "byte-offset", "case-sensitive", "color", "colors", "column", "count", "count-matches", "crlf", "engine", "file", "files", "files-with-matches", "files-without-match", "fixed-strings", "glob", "glob-case-insensitive", "heading", "no-heading", "iglob", "ignore-case", "include-zero", "invert-match", "json", "line-number", "no-line-number", "line-regexp", "max-columns", "max-columns-preview", "max-count", "max-depth", "max-filesize", "multiline", "multiline-dotall", "no-config", "no-ignore", "no-ignore-parent", "no-ignore-vcs", "no-messages", "null", "only-matching", "passthru", "pcre2", "pretty", "quiet", "regexp", "replace", "smart-case", "sort", "sortr", "stats", "threads", "trim", "type", "type-list", "type-not", "vimgrep", "with-filename", "no-filename", "word-regexp"],
  },
  // Not here: `-R`, `-S`, `-d` and `--directories` can follow links or recurse.
  grep: {
    short: /^-[abcEFGhHiIlLnopPqrsTuUvwxyzZ]*([ABCDefm].*)?$/s,
    long: ["basic-regexp", "extended-regexp", "fixed-strings", "perl-regexp", "regexp", "file", "ignore-case", "word-regexp", "line-regexp", "no-messages", "invert-match", "max-count", "byte-offset", "line-number", "line-buffered", "with-filename", "no-filename", "label", "only-matching", "quiet", "silent", "binary-files", "text", "devices", "include", "exclude", "exclude-dir", "recursive", "files-without-match", "files-with-matches", "count", "initial-tab", "null", "after-context", "before-context", "context", "color", "colour"],
  },
} satisfies Readonly<Record<string, { short: RegExp; long: readonly string[] }>>;
/** `gh auth status -t` prints the GitHub token. */
const GH_TOKEN_OPTIONS = /^(-[^-]*t|--show-token)/;
/**
 * jq words that read the environment, where tokens are, or a file named inside
 * the filter (`import ".ade/secrets/x" as $x`). The field `.env` is not one.
 */
const JQ_READING_WORDS = /(?<!(?:^|[^.])\.)\b(env|ENV|import|include)\b/;
/** jq options that take the filter, or tests that hold filters, from a file this check cannot see. */
const JQ_FILTER_FILE_OPTIONS = /^(-[^-]*f|--from-file|--run-tests)/;
/** `gh`'s own jq filter (`--jq env`, `-q env`). */
const GH_JQ_OPTIONS = /^(--jq|-[^-]*q)/;
/** Programs that move the folder the next command runs in. */
const FOLDER_PROGRAMS: ReadonlySet<string> = new Set(["cd", "set-location", "sl", "chdir"]);
/**
 * A read that walks folders and opens the files it finds reaches DAEX's data
 * folder (`.daex/secrets`) from any root above it, though no argument names
 * it: `grep -r token .` from the main checkout, or `grep -r token ../..` from a
 * lane. The literal-path guard cannot see that (nor where a `cd` before it
 * moved the working folder), so these reads are refused (ADE-308) unless the
 * walk itself skips the data folder: `grep -r` with an `--exclude-dir` for each
 * of its names (`.*`, or `.daex*` and `.ade*`). Reads that skip hidden folders
 * stay allowed: `rg` without a glob that matches the data folder, and `git
 * grep` over tracked files. Listings (`ls -R`, `find`, `tree`) show names only,
 * not contents.
 */
const DATA_FOLDER_NAMES = [ADE_DIR_NAME, LEGACY_ADE_DIR_NAME, ADE_ALPHA_HOME_NAME, LEGACY_ADE_ALPHA_HOME_NAME] as const;
const GREP_PROGRAMS: ReadonlySet<string> = new Set(["grep", "egrep", "fgrep"]);
const GREP_EXCLUDE_DIR = "--exclude-dir=";
/** grep options that may take the next word as their value, an `--exclude-dir=` included. */
const GREP_TAKES_NEXT_WORD = /^(-[^-ABCDefm]*[ABCDefm]|--(regexp|file|max-count|label|binary-files|devices|include|exclude|exclude-dir|after-context|before-context|context))$/;
/** PowerShell programs that list folders; a later `Select-String` in the pipe opens every file listed. */
const POWERSHELL_LISTING_PROGRAMS: ReadonlySet<string> = new Set(["get-childitem", "gci", "ls", "dir", "childitem"]);
const POWERSHELL_FILE_SEARCH_PROGRAMS: ReadonlySet<string> = new Set(["select-string", "sls"]);

/**
 * The words that are not options, or null when an option is not in the
 * program's list. Every word is judged on its own: an option's value counts as
 * an operand, and a `--` ends nothing, because it can be a value too.
 */
function operandsWithReadingOptions(program: keyof typeof READING_OPTIONS, args: string[]): string[] | null {
  const { short, long }: { short: RegExp; long: readonly string[] } = READING_OPTIONS[program];
  const operands: string[] = [];
  for (const word of args) {
    if (word === "--") continue;
    if (word === "-" || !word.startsWith("-")) operands.push(word);
    else if (word.startsWith("--") ? !long.includes(word.slice(2).split("=")[0]!) : !short.test(word)) return null;
  }
  return operands;
}

/** Whether an `--exclude-dir` value (a name, or its start and a `*`) skips a data folder name. */
function excludeDirSkips(value: string, name: string): boolean {
  return value === name || (/^\.[a-z-]*\*$/.test(value) && name.startsWith(value.slice(0, -1)));
}

/** grep reads files, or walks folders without the data folder's (`-r`, and in `ugrep` a filter such as `--include` too). */
function grepCommandIsReadOnly(args: string[]): boolean {
  if (!operandsWithReadingOptions("grep", args)) return false;
  const flags = args.map((word) => /^-([^-ABCDefm]*)/.exec(word)?.[1] ?? "").join("");
  if (!flags.includes("r") && !args.some((word) => /^--(recursive|include|exclude)/.test(word))) return true;
  // A walk that prints binary files as text prints `/proc/<process>/environ` too.
  if (/[az]/.test(flags) || args.some((word) => /^--(text|binary-files)/.test(word))) return false;
  // In `ugrep` a `!` cancels an exclusion before it (`--exclude-dir=!.ade`).
  if (args.some((word) => /^(--(include|exclude|exclude-dir)=)?!/.test(word))) return false;
  const end = args.indexOf("--");
  const excluded = args
    .filter((word, index) => word.startsWith(GREP_EXCLUDE_DIR) && (end < 0 || index < end) && !GREP_TAKES_NEXT_WORD.test(args[index - 1] ?? ""))
    .map((word) => word.slice(GREP_EXCLUDE_DIR.length));
  return DATA_FOLDER_NAMES.every((name) => excluded.some((value) => excludeDirSkips(value, name)));
}

/**
 * Whether an rg glob can match the data folder: rg then walks into it, hidden
 * or not. Only the last part of a glob decides that. A glob with `[`, `\`, a
 * control character, or a `/` or a `{` inside braces is not judged.
 */
function rgGlobAdmitsDataFolder(glob: string): boolean {
  if (glob.startsWith("!")) return false;
  if (/[[\\\p{Cc}]|\{[^}]*[{/]/u.test(glob)) return true;
  const last = glob.trim().replace(/\/+$/, "").split("/").at(-1) ?? "";
  const source = last
    .replace(/[.+^$()|]/g, "\\$&")
    .replace(/\*+/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\{([^}]*)\}/g, (_braces, list: string) => `(?:${list.replace(/,/g, "|")})`);
  if (/[{}]/.test(source)) return true;
  const pattern = new RegExp(`^${source}$`, "i");
  return DATA_FOLDER_NAMES.some((name) => pattern.test(name));
}

/** rg skips hidden folders, except with `-uu` or a glob that matches one. */
function rgCommandIsReadOnly(args: string[]): boolean {
  if (!operandsWithReadingOptions("rg", args)) return false;
  let unrestricted = 0;
  for (const [index, word] of args.entries()) {
    // A short cluster up to its first letter that takes a value; `-g=x` is `-g x`.
    const [, flags = "", short, shortValue] = /^-([^-ABCdefgjmMrtT]*)(g=?(.*))?/s.exec(word) ?? [];
    const [long, , longValue] = /^--i?glob(=(.*))?$/s.exec(word) ?? [];
    unrestricted += flags.split("u").length - 1;
    if ((short || long) && rgGlobAdmitsDataFolder((shortValue || longValue) ?? args[index + 1] ?? "")) return false;
  }
  return unrestricted < 2;
}

/** `uniq in out` and `uniq - out` write `out`. BSD's also reads an option after `in` as the file to write. */
function uniqCommandIsReadOnly(args: string[]): boolean {
  const operands = operandsWithReadingOptions("uniq", args);
  return operands !== null && !args.includes("--") && (operands.length === 0 || (operands.length === 1 && operands[0] === args.at(-1)));
}

/** `date` prints the time, and sets it when an operand is a time: only `+format`, or an option's value, passes. */
function dateCommandIsReadOnly(args: string[]): boolean {
  if (!operandsWithReadingOptions("date", args)) return false;
  return args.every((word, index) => /^[-+]./.test(word) || /^(-[jnRu]*[dr]|--date|--reference)$/.test(args[index - 1] ?? ""));
}

/**
 * Whether an argument names a process's folder on Linux (`/proc/<process>`).
 * `environ` holds its environment, tokens included, and `fd`, `cwd` and `root`
 * reach the files it has open, the data folder's too, by another name. A walk
 * that starts above those folders reaches them as well.
 */
function namesProcessData(program: string, word: string): boolean {
  const place = path.posix.normalize(word.replace(/^-[^=]*=/, ""));
  if (/(^|\/)(proc\/(self|thread-self|\d+)(\/|$)|environ\/?$)/.test(place)) return true;
  if (FOLDER_PROGRAMS.has(program)) return /(^|\/)proc\/?$|^\/$/.test(place);
  return (program === "rg" || GREP_PROGRAMS.has(program)) && /^\/(proc\/?)?$/.test(place);
}

/**
 * Whether a command goes up with `..` and names `proc` or `fd`. `/proc/net` and
 * `/dev/fd` are links into a process's folder, so `/proc/net/../../<process>`
 * is another one, and a `cd` or the command's folder can hide the start of the path.
 */
function climbsInsideProcessData(cwd: string, segments: Segment[]): boolean {
  const args = segments.flatMap((words) => words.slice(1).map((word) => word.text));
  return args.some((word) => /(^|[\\/=]|^-[A-Za-z0-9]+)\.\.([\\/]|$)/.test(word))
    && [cwd, ...args].some((word) => /(^|[\\/=])(proc|fd)([\\/]|$)/.test(word));
}

/** Null-device targets a redirection may name. */
const NULL_TARGETS: Readonly<Record<ReadOnlyShellDialect, ReadonlySet<string>>> = {
  bash: new Set(["/dev/null"]),
  // `NUL` is a file name on a POSIX host; only Windows makes it the null device.
  powershell: new Set(["$null", "nul", "NUL"]),
};
/**
 * An argument naming DAEX's data folder or a path through it (`./.daex`,
 * `--path=.daex/x`). Both names: after the move `.ade` is a link to `.daex`,
 * and either reaches the same secrets (DAEX-TRACKED-ADE: projects that track
 * `.ade/` keep that folder, so `.ade` stays guarded). Also a channel's own home
 * (`.daex-alpha`), a path from a drive's current folder (`C:.ade`), and the dots
 * and spaces that Windows drops from a name's end.
 */
const ADE_DIR_ARGUMENT = new RegExp(String.raw`(^|[\\/=,]|(^|[=,])[a-z]:)${ADE_DIR_NAME_PATTERN}(?:-[a-z]+)?[. ]*([\\/,:]|$)`, "i");
/** Other names of the folder: its short name on Windows (`ADE~1`), and macOS's `/.vol/<device>/<inode>`. */
const ADE_DIR_OTHER_NAME = /[\\/]\.vol([\\/]|$)|(^|[\\/=,:])(ade[a-z-]{0,3}|daex[a-z-]{0,2}|(ad|da)[0-9a-f]{4})~\d/i;
/** A lane's own checkout under `.daex/worktrees/<lane>/` (or `.ade/...`), which holds no DAEX data. */
const ADE_LANE_WORKTREE = new RegExp(String.raw`(^|[\\/=])${ADE_DIR_NAME_PATTERN}[\\/]worktrees[\\/][^\\/]+([\\/]|$)`, "gi");

/**
 * Whether an argument reaches ADE's own data in `.ade` (secrets, the
 * database). A path inside a lane's checkout (`/repo/.ade/worktrees/x/src`)
 * does not; one that climbs back out of it with `..` is refused.
 */
function namesAdeData(word: string): boolean {
  // A path can follow a short option with no space (`-f.ade/x`), and some file systems skip invisible characters.
  const name = word.replace(/\p{Cf}/gu, "").replace(/^-[A-Za-z0-9]+(?=\.)/, "");
  if (ADE_DIR_OTHER_NAME.test(name)) return true;
  if (!ADE_DIR_ARGUMENT.test(name)) return false;
  if (/(^|[\\/=])\.\.([\\/]|$)/.test(name)) return true;
  return ADE_DIR_ARGUMENT.test(name.replace(ADE_LANE_WORKTREE, "$1lane$2"));
}
/**
 * Whether an argument goes up with `..` while the command runs in, or names, a
 * folder inside DAEX's data. A `cd` can move the start of any path, so where
 * the `..` ends is not judged.
 */
function climbsInsideAdeData(folder: string, segments: Segment[]): boolean {
  const args = segments.flatMap((words) => words.slice(1).map((word) => word.text));
  // zsh setups alias `...` to `../..`; PowerShell takes `-Path:..`.
  return args.some((word) => /\.\.[\\/,]|(^|[\\/=:,])\.{2,}$/.test(word))
    && [folder, ...args].some((word) => ADE_DIR_ARGUMENT.test(word));
}
/**
 * Whether the command starts inside DAEX's data. A personal chat works in a
 * folder that DAEX made for it below `~/.daex`, so a folder in the chat's own
 * is judged by its path from there.
 */
function startsInsideAdeData(folder: string, root: string): boolean {
  return namesAdeData(isPathInside(folder, root) ? path.relative(root, folder) : folder);
}
/**
 * Whether a PowerShell cmdlet argument may name a provider path (`env:`,
 * `Env:GITHUB_TOKEN`, `HKCU:\Software`, `Microsoft.PowerShell.Core\Environment::`,
 * also inside a `a.md,env:X` list or after a `-Path:` colon): `gci env:` reads
 * every environment variable, a token among them, with no `$` for the
 * expansion check to catch. A colon left after a `-Name:` and a drive letter
 * (`C:\repo`) is refused; a native program (`git show HEAD:a.ts`) never
 * resolves provider paths.
 */
function mayNamePowerShellProviderPath(word: string): boolean {
  return word.replace(/^-[A-Za-z]+:/, "").replace(/^[A-Za-z]:/, "").includes(":");
}
/**
 * Programs PowerShell may pipe into: they read the piped text or objects, never
 * a path from them. `Get-Content paths.txt | Get-Item` resolves every line as a
 * path, `env:GITHUB_TOKEN` among them, so any other reader is refused there.
 */
const POWERSHELL_PIPE_TARGETS: ReadonlySet<string> = new Set([
  "select-string", "sls", "select-object", "select", "sort-object", "sort", "measure-object", "measure",
  "format-table", "ft", "format-list", "fl", "out-string", "write-output", "echo", "write-host",
  "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "uniq", "cut", "jq", "nl",
]);
/** Programs with their own argument check, which PowerShell runs as native programs. */
const POWERSHELL_NATIVE_PROGRAMS: ReadonlySet<string> = new Set(["ade", "git", "gh"]);
/**
 * An argument that a Cygwin program (Git for Windows' `sed`, `grep`, `cat`)
 * reads again when a Windows shell starts it: `'` quotes, `{a,b}` is two
 * arguments, `@file` is that file's arguments, and a `\` can go away. The
 * program then gets another text than the one this check judged.
 */
const CYGWIN_REREADS = /^@|['{}]|\\\\|[()].*\\|\\.*[()]/s;
/** Programs that are never Cygwin's: their own Windows build, or a command of the shell. */
const NOT_CYGWIN_PROGRAMS: ReadonlySet<string> = new Set([...POWERSHELL_NATIVE_PROGRAMS, "rg", "jq", "echo", "cd"]);
/** Where a shell wrapper's absolute path may be (`/bin/zsh -lc ...`): exactly these folders, whose files the system or its administrator installs. */
const TRUSTED_SHELL = /^\/(bin|usr\/bin|usr\/local\/bin|opt\/homebrew\/bin)\/[^\\/]+$/;
/** The same on Windows. Elsewhere `c:/windows/bash` is a path in the working folder. */
const TRUSTED_WINDOWS_SHELL = /^[a-z]:[\\/](windows[\\/](system32|syswow64)[\\/](windowspowershell[\\/]v1\.0[\\/])?|program files[\\/]powershell[\\/]\d+(-preview)?[\\/])[^\\/]+$/i;

/**
 * One word of a command. `unsafe` marks a word the shell would rewrite before
 * the program sees it, so its text cannot be judged: a `$` expansion outside
 * single quotes, or a glob (`*`, `?`, `[`). A glob could expand to a file named
 * `-delete`, or to `.ade/secrets/...` past a guard that reads the literal
 * path. Bash expands only unquoted globs; PowerShell readers expand wildcards
 * in quoted paths too, so there every glob character counts. zsh can also
 * expand `^` and `#` (`.^git`, `x#.ade`); only a name that starts with a dot
 * matters there, and `HEAD^` and `a#b` stay plain words.
 */
type Word = { text: string; unsafe: boolean };
/** One command; `piped` when a `|` feeds it, `called` when PowerShell's `&` runs it. */
type Segment = Word[] & { piped?: boolean; called?: boolean };
/** Longer than any read a person or an agent writes, and short enough for every pattern in this file. */
const MAX_COMMAND_LENGTH = 20_000;

/**
 * A word that PowerShell does not hand to a program as it reads: Windows
 * PowerShell drops an empty one and leaves a `"` or an ending `\` to break the
 * quotes around it (`'a" --output=x "'` is three arguments), and every version
 * cuts a parameter at some dots and colons (`-M./x`, `a,-M:x`, `-S:-M:x`).
 */
const POWERSHELL_RESPLIT_WORD = /^$|"|\s.*\\$|(^|[,:])-[^-.:][^.:]*\.|,-[^:]*:|^-[^:]*:-[^:]*:/s;

/**
 * Splits a command into its commands' words, honoring quotes. Returns null
 * for any construct this check refuses outright.
 */
function splitCommand(command: string, dialect: ReadOnlyShellDialect): Segment[] | null {
  if (command.length > MAX_COMMAND_LENGTH) return null;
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
  let word = "";
  let wordStarted = false;
  let wordUnsafe = false;
  let wordQuoted = false;
  let wordHash = false;
  let wordList = false;
  let quote: "'" | '"' | null = null;
  // A redirection's target is the next word; it must name the null device.
  let pendingRedirect = false;

  const endWord = (): boolean => {
    if (!wordStarted) return true;
    if (pendingRedirect) {
      if (!NULL_TARGETS[dialect].has(word)) return false;
      pendingRedirect = false;
    } else {
      if (dialect === "powershell" && POWERSHELL_RESPLIT_WORD.test(word)) return false;
      // After a `--`, PowerShell cuts `-M:x` too.
      if (dialect === "powershell" && /^-.*:/s.test(word) && words.some((before) => before.text === "--")) return false;
      words.push({ text: word, unsafe: wordUnsafe || (wordHash && word.includes(".")) });
    }
    word = "";
    wordStarted = false;
    wordUnsafe = false;
    wordQuoted = false;
    wordHash = false;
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
    piped = false;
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
        }
        quote = null;
      }
      // Inside bash double quotes a backslash escapes only `$`, a backtick, `"`, `\` and a newline (which it removes).
      else if (char === "\\" && quote === '"' && dialect === "bash" && /[$`"\\\n]/.test(command[i + 1] ?? "")) {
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
      quote = char;
      wordStarted = true;
      wordQuoted = true;
      continue;
    }
    if (char === "\\" && dialect === "bash") {
      if (i + 1 >= command.length) return null;
      const next = command[++i]!;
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
      piped = !or;
      continue;
    }
    if (char === "&") {
      if (command[i + 1] === "&") {
        i += 1;
        if (!endSegment()) return null;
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
    if (char === "$") wordUnsafe = true;
    if (char === "*" || char === "?" || char === "[") wordUnsafe = true;
    if ((char === "^" || char === "#") && /(^|[\\/=:])\.[^\\/]*$/.test(word)) wordUnsafe = true;
    if (char === "#") wordHash = true;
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

/**
 * How `cmd.exe` may split a line: `'` quotes nothing, `^` goes away, and `;`
 * separates nothing. An agent that escapes the line's quotes (`\"`) ends them
 * early there, so no quote counts, and each word is judged on its own. Null
 * when the line writes a file, or may name a variable that `cmd.exe` replaces
 * (`%GITHUB_TOKEN%`, and also git's `%h%x09`).
 */
function splitForCmd(command: string): Segment[] | null {
  if (/%[^%\s:]+(:([~*][^%]*|[^%]*=[^%]*)?)?%|\^[\r\n]/.test(command)) return null;
  const line = command.replace(/["'^]/g, "").replace(/;|[12]?>&[12](?=[\s&|;]|$)/g, " ");
  if (/[<>]/.test(line)) return null;
  return line.split(/[&|\r\n]+/).filter((part) => part.trim()).map((part) => {
    const words: Segment = part.trim().split(/\s+/).map((text) => ({ text, unsafe: false }));
    // The rest of a `cd` line is the folder's name.
    return FOLDER_PROGRAMS.has(programName(words[0]) ?? "") ? words.slice(0, 2) : words;
  });
}

/** The CLI path variable in a shell's spelling: `$DAEX_CLI_PATH`, `${env:DAEX_CLI_PATH}` (and the `ADE_` names). */
const CLI_PATH_VARIABLE = new RegExp(String.raw`^\$(\{)?(env:)?${ENV_NAME_PREFIX_SOURCE}_CLI_PATH(\})?$`, "i");
/** The CLI under its bin-dir variable: `$DAEX_CLI_BIN_DIR/daex.cmd` (either variable name, either command name). */
const CLI_BIN_DIR_COMMAND = new RegExp(String.raw`^\$(\{)?(env:)?${ENV_NAME_PREFIX_SOURCE}_CLI_BIN_DIR(\})?[\\/]${ADE_CLI_NAME_SOURCE}(\.cmd|\.exe|\.ps1)?$`, "i");

/**
 * The program a command's first word names, or null when this check cannot
 * trust it. A bare name (`ls`, `ade.cmd`) and ADE's own CLI variables
 * (`$DAEX_CLI_PATH`, `$ADE_CLI_PATH`) are trusted; any other path is not, since `./scripts/ls`
 * can do anything. `trustedPath` admits the absolute paths it matches (a
 * provider's `/bin/zsh -lc` wrapper).
 */
function programName(word: Word | undefined, trustedPath?: RegExp): string | null {
  if (!word) return null;
  const raw = word.text;
  if (CLI_PATH_VARIABLE.test(raw)) return "ade";
  if (CLI_BIN_DIR_COMMAND.test(raw)) return "ade";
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
 * line is for bash, `"$DAEX_CLI_PATH" linear issue`).
 */
function powerShellMayRunOther(words: Segment): boolean {
  const first = words[0]?.text ?? "";
  if (!first.startsWith("$")) return false;
  return words.called ? !/^\$\{?env:/i.test(first) : !/^[a-z]/i.test(words[1]?.text ?? "");
}

function adeCommandIsReadOnly(args: string[]): boolean {
  if (argvAlwaysShowsHelp(args)) return true;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (positionals.length === 0 && ADE_GLOBAL_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    // Bare, `--socket` is the default socket and the next word is the group;
    // the CLI takes that word as the path only when it reads as one.
    if (positionals.length === 0 && arg === "--socket") {
      if (!looksLikeSocketPathOverride(args[i + 1] ?? "")) return false;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      // An unknown option before the group may take a value that would be
      // read as the group, so refuse rather than guess.
      if (positionals.length === 0 && !arg.includes("=") && arg !== "--text" && arg !== "--json") return false;
      // Nor between the group and its verb: `ade linear --team issue create`
      // runs `create`, though its words read `linear issue`.
      const group = positionals[0];
      if (group && !ADE_READ_ANY_ARGS.has(group) && !ADE_READ_BARE.has(group)
        && positionals.length < (ADE_NESTED_GROUPS.has(group) ? 3 : 2)) return false;
      continue;
    }
    positionals.push(arg);
    if (positionals.length >= 3) break;
  }
  const [group, second, third] = positionals;
  if (!group) return false;
  if (ADE_READ_ANY_ARGS.has(group)) return true;
  if (ADE_READ_BARE.has(group)) return !second;
  // `mcp servers add` and `mcp servers remove` ask the person for a change.
  if (group === "mcp" && third && third !== "list") return false;
  if (ADE_NESTED_GROUPS.has(group)) return Boolean(second && third && READ_ONLY_ADE.has(`${group} ${second} ${third}`));
  return Boolean(second && READ_ONLY_ADE.has(`${group} ${second}`));
}

/**
 * sed options that only change how it reads or prints. Anything else is
 * refused: `-i`/`-I`/`--in-place` edit files, `-f` reads a script this check
 * cannot see, BSD `-a` opens `w` files early, and GNU takes any prefix of a
 * long option (`--in` is `--in-place`), so only these exact words pass.
 */
const SED_FLAG_LETTERS = new Set(["n", "E", "r", "s", "u", "z"]);
const SED_LONG_FLAGS: ReadonlySet<string> = new Set(["--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data", "--posix", "--sandbox"]);
/** sed commands that only print, or move text between its own buffers. */
const SED_PLAIN_COMMANDS = new Set(["p", "P", "=", "d", "D", "n", "N", "h", "H", "g", "G", "x"]);
/** A sed address: a line, `$`, `first~step`, or `/regex/` (with `I`/`M`). */
const SED_ADDRESS = String.raw`(?:\d+(?:~\d+)?|\$|/(?:[^/\\\n]|\\.)*/[IM]*)`;
const SED_ADDRESS_RANGE = new RegExp(String.raw`^${SED_ADDRESS}(?:\s*,\s*(?:${SED_ADDRESS}|[+~]\d+))?`);
/**
 * A sed pattern whose brackets all close inside it. In BSD sed a delimiter in
 * brackets does not end the pattern (`s/[/]/;/w out/p` writes `out/p`), so
 * where any other pattern ends is not certain. Each part has one way to match,
 * so a long pattern takes no more than its length.
 */
const SED_PATTERN = /^(?:[^[\\]|\\.|\[(?:\^?\]|(?!\^?\]))(?:\[:[a-z]+:\]|[^[\]\\]|\\[^\]])*\])*$/s;

/**
 * Whether a sed script only reads: every command prints (`p`, `=`, `l`),
 * stops (`q`), deletes from its own output (`d`), or substitutes into its
 * output (`s` with flags among `g p i I m M` and digits, `y`). `w`, `W`,
 * `r`, `R`, `e`, the `w` and `e` flags of `s`, labels and branches, and the
 * text commands (`a`, `i`, `c`) are all refused: a script that cannot be read
 * this strictly is refused rather than judged.
 */
function sedScriptIsReadOnly(script: string): boolean {
  let i = 0;
  const skipSpace = () => { while (i < script.length && /[ \t]/.test(script[i]!)) i += 1; };
  // After a command: only spaces, then the end, `;`, a newline or a block's `}`.
  const atCommandEnd = (): boolean => {
    skipSpace();
    return i >= script.length || script[i] === ";" || script[i] === "\n" || script[i] === "}";
  };
  while (i < script.length) {
    const char = script[i]!;
    if (/[\s;}]/.test(char)) {
      i += 1;
      continue;
    }
    const address = SED_ADDRESS_RANGE.exec(script.slice(i));
    if (address) {
      for (const [, pattern] of address[0].matchAll(/\/((?:[^/\\\n]|\\.)*)\//g)) if (!SED_PATTERN.test(pattern!)) return false;
      i += address[0].length;
    }
    skipSpace();
    if (script[i] === "!") {
      i += 1;
      skipSpace();
    }
    const command = script[i];
    if (command === undefined) return false;
    i += 1;
    if (command === "{") continue;
    if (SED_PLAIN_COMMANDS.has(command)) {
      if (!atCommandEnd()) return false;
      continue;
    }
    if (command === "q" || command === "Q" || command === "l") {
      while (i < script.length && /\d/.test(script[i]!)) i += 1;
      if (!atCommandEnd()) return false;
      continue;
    }
    if (command === "s" || command === "y") {
      const delimiter = script[i];
      if (!delimiter || /[\w\s\\]/.test(delimiter)) return false;
      i += 1;
      // The pattern and the replacement, each up to an unescaped delimiter (a backslash escapes any character).
      const patternStart = i;
      for (let part = 0; part < 2; part += 1) {
        while (i < script.length && script[i] !== delimiter) {
          if (script[i] === "\n") return false;
          i += script[i] === "\\" ? 2 : 1;
        }
        if (i >= script.length) return false;
        if (part === 0 && command === "s" && !SED_PATTERN.test(script.slice(patternStart, i))) return false;
        i += 1;
      }
      // `s` flags that only change the match or print; `w` (write) and `e` (run) end the scan and are refused.
      if (command === "s") while (i < script.length && /[gpiImM0-9]/.test(script[i]!)) i += 1;
      if (!atCommandEnd()) return false;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * `strings` reads the files it is given, but GNU's reads `@file` as more
 * arguments (a path into the data folder the literal-path guard never sees),
 * and Sysinternals' `-s` (Windows) walks every folder under the one named, the
 * data folder among them: both are refused, `-s` in any short cluster (`-as`)
 * or as `/s`.
 */
function stringsCommandIsReadOnly(args: string[]): boolean {
  return !args.some((word) => word.startsWith("@")
    || (/^-[^-]/.test(word) && /s/i.test(word.slice(1)))
    || /^\/s$/i.test(word));
}

/** sed with only reading options and a script that only reads (`sed -n '1,50p' file`). */
function sedCommandIsReadOnly(args: string[]): boolean {
  const scripts: string[] = [];
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    // GNU sed moves options after a file to the front, but under POSIXLY_CORRECT the first
    // word that is not an option is the script (`sed 'w out' -e p in` runs `w out`): with an
    // option after it, which word is the script depends on that setting, so it is refused.
    if (positionals.length > 0 && word.startsWith("-") && word.length > 1) return false;
    if (word === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (word === "--expression") {
      const next = args[++index];
      if (next === undefined) return false;
      scripts.push(next);
      continue;
    }
    if (word.startsWith("--expression=")) {
      scripts.push(word.slice("--expression=".length));
      continue;
    }
    if (word.startsWith("--")) {
      if (!SED_LONG_FLAGS.has(word)) return false;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      // A short cluster (`-nE`); `e` takes the rest of it, or the next word, as a script.
      for (let j = 1; j < word.length; j += 1) {
        const letter = word[j]!;
        if (letter === "e") {
          const rest = word.slice(j + 1);
          const value = rest || args[++index];
          if (value === undefined) return false;
          scripts.push(value);
          break;
        }
        if (!SED_FLAG_LETTERS.has(letter)) return false;
      }
      continue;
    }
    positionals.push(word);
  }
  if (scripts.length === 0) {
    const script = positionals.shift();
    if (script === undefined) return false;
    scripts.push(script);
  }
  return scripts.every(sedScriptIsReadOnly);
}

/** A git command from its subcommand on, and the folders its `-C` options name. */
function gitSubcommand(args: string[]): { rest: string[]; folders: string[] } {
  let rest = args;
  const folders: string[] = [];
  while (rest.length > 0) {
    const head = rest[0]!;
    if (head === "--no-pager" || head === "--no-optional-locks" || head === "-P") rest = rest.slice(1);
    else if (head === "-C") {
      folders.push(rest[1] ?? "");
      rest = rest.slice(2);
    } else break;
  }
  return { rest, folders };
}

/**
 * Whether a place may be outside the chat's folder. A `..` always may: after a
 * link, or after a `cd` that failed, it does not end where its text says. With
 * no known folder, only a lane's own checkout is a safe absolute path.
 */
function leavesFolder(place: string, options: ReadOnlyShellOptions): boolean {
  const name = place.replace(/\\/g, "/");
  if (/^~|(^|\/)\.{2,}(\/|$)/.test(name)) return true;
  if (!/^(\/|[A-Za-z]:)/.test(name)) return false;
  if (options.cwd !== undefined) return !isPathInside(path.resolve(options.cwd, name), options.root ?? options.cwd);
  return name.replace(ADE_LANE_WORKTREE, "") === name;
}

/** Where a place is on disk, links and `..` followed as the system does, or null when nothing is there. */
function realPlace(folder: string, place: string): string | null {
  try {
    return fs.realpathSync.native(path.isAbsolute(place) ? place : `${folder}${path.sep}${place}`);
  } catch {
    return null;
  }
}

/**
 * The folders a place can be, seen from each of `folders`: as its text says,
 * where a link before a `..` leads, and below the home folder for a `~`, which
 * may be quoted. Null when a shell gives the place another meaning (`~+`,
 * `~name`, `C:name`, a mount of Git Bash) or there are too many to follow.
 */
function foldersFrom(folders: string[], place: string): string[] | null {
  if (/^(~|[A-Za-z]:)[^\\/]/.test(place) || folders.length > 16) return null;
  let name = place;
  if (path.sep === "\\" && place.startsWith("/")) {
    const drive = /^\/([a-z])(\/.*)?$/i.exec(place);
    if (!drive) return null;
    name = `${drive[1]}:${drive[2] ?? "/"}`;
  }
  const named = folders.map((folder) => path.resolve(folder, name));
  if (name.includes("..")) named.push(...folders.map((folder) => realPlace(folder, name)).filter((real) => real !== null));
  if (name.startsWith("~")) named.push(path.join(os.homedir(), name.slice(1)));
  return [...new Set(named)];
}

/** Every folder the next command can be in: a `cd` that fails leaves it in the one before, and a bare one goes home. */
function foldersAfterCd(folders: string[], place = "~"): string[] | null {
  const next = foldersFrom(folders, place);
  return next && [...folders, ...next];
}

/**
 * Whether git, started in this folder, takes an ordinary folder of the project
 * for its repository. A project can hold `HEAD`, `objects/` and `refs/` with a
 * `config` that names a program, and even `git status` runs that program. Git
 * looks in the folder and each one above it, for a `.git` first.
 */
function insideEmbeddedRepository(folder: string): boolean {
  try {
    let place = fs.realpathSync(folder);
    for (;;) {
      const has = (...names: string[]): fs.Stats | undefined => fs.lstatSync(path.join(place, ...names), { throwIfNoEntry: false });
      if (has(".git")?.isFile() || has(".git", "HEAD")) return false;
      const head = has("HEAD");
      if (head && !head.isDirectory() && (has("objects") || has("commondir"))) return true;
      const above = path.dirname(place);
      if (above === place) return false;
      place = above;
    }
  } catch (error) {
    // Nothing runs in a folder that is not there.
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

/**
 * A folder of another computer, on Windows. Even a look at one sends the
 * person's sign-in to that computer, so it is refused before any look.
 */
const WINDOWS_SHARE = /(^(-[^=:]*[=:]|-[A-Za-z])?|,)[\\/]{2}[^\\/\s]/;

/**
 * Whether the disk makes a command do more than its text says. It can run in a
 * folder that git takes for a repository, or go from outside DAEX's data to a
 * lane's checkout: an agent's shell can stay there, and nothing in the next
 * command shows that `cat ../../secrets/x` is a path into that data. Or a link
 * of the project leads to that data (`docs -> ../../secrets`) or a process's.
 */
function reachesPastItsText(start: string, root: string, segments: Segment[]): boolean {
  const realRoot = realPlace(root, "") ?? root;
  const leadsIntoData = (folder: string, place: string): boolean => {
    const real = realPlace(folder, place);
    return real !== null && (startsInsideAdeData(real, realRoot) || namesProcessData("", real));
  };
  const namesData = (folder: string): boolean => ADE_DIR_ARGUMENT.test(folder) || ADE_DIR_ARGUMENT.test(realPlace(folder, "") ?? "");
  const outsideData = !namesData(start);
  if (insideEmbeddedRepository(start)) return true;
  let folders = [start];
  for (const words of segments) {
    const program = programName(words[0]) ?? "";
    const args = words.slice(1).map((word) => word.text);
    if (args.length * folders.length > 2_000) return true;
    // PowerShell takes a path after a colon, and a list of them.
    const places = args.map((word) => word.replace(/^-[^=:]*[=:]/, "")).flatMap((word) => [word, ...word.split(",")]);
    if (folders.some((folder) => places.some((place) => leadsIntoData(folder, place)))) return true;
    let entered: string[] | null = [];
    if (FOLDER_PROGRAMS.has(program)) {
      entered = foldersAfterCd(folders, args[0]);
      if (outsideData && entered?.some(namesData)) return true;
      folders = entered ?? folders;
    } else if (program === "git") {
      entered = gitSubcommand(args).folders.reduce<string[] | null>((from, place) => from && foldersFrom(from, place), folders);
    }
    if (!entered || entered.some(insideEmbeddedRepository)) return true;
  }
  return false;
}

/** Revisions that no folder in a workspace is named like: `HEAD~2`, `HEAD:src`, `@{u}`, `main...HEAD`. */
const GIT_REVISION = /^(HEAD|@)([~^]\d*)*(:|$)|@\{[^}]+\}|[^\\/.]\.{2,3}([^\\/.]|$)/;
/** `git diff` options that never take the next word as their value (`-S main..x a b` compares `a` with `b`). */
const GIT_DIFF_FLAG = /^(--(stat|shortstat|numstat|summary|name-only|name-status|cached|staged|merge-base|raw|patch|check|quiet|exit-code|color|no-color|word-diff|no-ext-diff|no-renames|minimal|ignore-all-space|ignore-space-change|ignore-blank-lines)|--[a-z-]+=.*|-[pwbuRWaz]|-[UMCB]\d*)$/s;

/**
 * Whether a `git diff` can compare two folders instead of two revisions. It
 * then prints every file below them, the data folder's too, like `grep -r`.
 * Git does that for `--no-index`, and for any two paths, with or without a
 * `--`, when one is outside the repository or git sees no repository. That
 * needs both paths to exist, so in a known folder two operands pass when one
 * of them does not. Elsewhere one must look like a revision, and `.` may not
 * be the other. No operand may leave the chat's folder.
 */
function gitDiffWalksFolders(segments: Segment[], options: ReadOnlyShellOptions): boolean {
  let moved = options.cwd !== undefined && !isPathInside(options.cwd, options.root ?? options.cwd);
  let folders = [options.cwd ?? options.startsIn].filter((folder) => folder !== undefined);
  for (const words of segments) {
    const program = programName(words[0]) ?? "";
    const args = words.slice(1).map((word) => word.text);
    if (FOLDER_PROGRAMS.has(program)) {
      const next = args[0] === undefined || leavesFolder(args[0], options) ? null : foldersAfterCd(folders, args[0]);
      moved ||= next === null;
      folders = next ?? folders;
    }
    if (program !== "git") continue;
    const { rest, folders: gitFolders } = gitSubcommand(args);
    if (rest[0] !== "diff") continue;
    if (rest.some((word) => word.length > 5 && "--no-index".startsWith(word))) return true;
    // After a `--` every word is a path, also one that starts with `-`.
    const end = rest.includes("--") ? rest.indexOf("--") : rest.length;
    const places = rest.filter((word, index) => index > 0 && (index > end || word === "-" || !word.startsWith("-")));
    if (places.length < 2) continue;
    if (moved || [...gitFolders, ...places].some((place) => leavesFolder(place, options))) return true;
    // Git compares the first two paths. An option this check does not know may
    // take a word as its value, and then any two can be the first.
    const takesWords = (word: string): boolean => word.startsWith("-") && word !== "-" && !GIT_DIFF_FLAG.test(word);
    const first = rest.slice(1, end).some(takesWords) ? places : places.slice(0, 2);
    const canCompare = (folder: string): boolean => first
      .filter((place) => place === "-" || fs.existsSync(path.resolve(folder, ...gitFolders, place))).length >= 2;
    if (folders.some(canCompare)) return true;
    if (options.cwd !== undefined) continue;
    const namesRevision = rest.slice(1, end).some((word, index) => GIT_REVISION.test(word) && !takesWords(rest[index]!));
    if (!namesRevision || places.some((place) => /^[.\\/]*$/.test(place))) return true;
  }
  return false;
}

function gitCommandIsReadOnly(args: string[]): boolean {
  const { rest } = gitSubcommand(args);
  if (rest.some((word) => GIT_RUNNING_OPTIONS.test(word))) return false;
  const sub = rest[0] ?? "";
  if (sub === "grep") return operandsWithReadingOptions("git grep", rest.slice(1)) !== null;
  if (READ_ONLY_GIT.has(sub)) return true;
  const firstWords = GIT_READ_ONLY_FIRST_WORD[sub];
  if (firstWords && !firstWords.has(rest[1] ?? "")) return false;
  const allowed = GIT_READ_ONLY_WITH_OPTIONS[sub];
  if (!allowed) return false;
  return rest.slice(1).every((word) => allowed.has(word));
}

function ghCommandIsReadOnly(args: string[]): boolean {
  // The filter can follow its letter with no space (`-qenv`).
  if (args.some((word) => GH_JQ_OPTIONS.test(word)) && args.some((word) => JQ_READING_WORDS.test(word.replace(/^-[^-]*?q/, " ")))) return false;
  const [group, verb] = args;
  if (group === "auth" && args.some((word) => GH_TOKEN_OPTIONS.test(word))) return false;
  if (`${group} ${verb}` !== "run list" && args.some((word) => GH_BROWSER_OPTIONS.test(word))) return false;
  if (group === "api") {
    return !args.slice(1).some((word) => GH_API_WRITING_OPTIONS.test(word));
  }
  return Boolean(group && verb && READ_ONLY_GH.has(`${group} ${verb}`));
}

function segmentIsReadOnly(words: Segment, dialect: ReadOnlyShellDialect, options: ReadOnlyShellOptions): boolean {
  const program = programName(words[0]);
  if (!program) return false;
  if (options.programs && !options.programs.has(program)) return false;
  // An argument the shell would rewrite cannot be judged from its text.
  if (words.slice(1).some((word) => word.unsafe)) return false;
  const args = words.slice(1).map((word) => word.text);
  if (dialect === "powershell") {
    if (powerShellMayRunOther(words)) return false;
    const isCmdlet = POWERSHELL_READ_ONLY_PROGRAMS.has(program);
    if ((isCmdlet || POWERSHELL_READER_ALIASES.has(program)) && args.some((word) => POWERSHELL_VARIABLE_OPTIONS.test(word))) return false;
    if (!isCmdlet && !NOT_CYGWIN_PROGRAMS.has(program) && args.some((word) => CYGWIN_REREADS.test(word))) return false;
  }
  if (args.some((word) => namesProcessData(program, word))) return false;
  // ADE's own folder holds the project's secrets; a read that names it, or a
  // path through it (`grep -r . ./.ade`), is refused rather than judged.
  // PowerShell takes a path straight after a parameter's colon (`-Path:.ade`).
  // An `--exclude-dir=.ade` keeps a read out of it.
  if (args.some((word) => !(GREP_PROGRAMS.has(program) && word.startsWith(GREP_EXCLUDE_DIR)) && namesAdeData(dialect === "powershell" ? word.replace(/^-[A-Za-z]+:/, "") : word))) return false;
  // On Windows the CLI is a batch file, and `cmd.exe` reads its arguments again: `daex search "x&calc"` starts `calc`.
  const mayBeBatchFile = (dialect === "powershell" || process.platform === "win32") && (program === "ade" || /\.(cmd|bat)$/i.test(words[0]!.text));
  if (mayBeBatchFile && args.some((word) => /[&|<>^%"()\r\n]/.test(word))) return false;
  if (dialect === "powershell" && !POWERSHELL_NATIVE_PROGRAMS.has(program) && args.some(mayNamePowerShellProviderPath)) return false;
  if (dialect === "powershell" && words.piped && !POWERSHELL_NATIVE_PROGRAMS.has(program) && !POWERSHELL_PIPE_TARGETS.has(program)) return false;
  if (program === "ade") return !args.some((word) => WRITING_OPTIONS.test(word)) && adeCommandIsReadOnly(args);
  // `-o` is "or" here.
  if (program === "find") return operandsWithReadingOptions("find", args) !== null;
  if (args.some((word) => WRITING_OPTIONS.test(word))) return false;
  if (program === "git") return gitCommandIsReadOnly(args);
  if (program === "gh") return ghCommandIsReadOnly(args);
  // `cd OLD NEW` (zsh) and `cd -Path:..` go to a folder that no argument names.
  if (FOLDER_PROGRAMS.has(program) && (args.length > 1 || /^(-|\.{3,}$)/.test(args[0] ?? ""))) return false;
  if (program === "jq") return !args.some((word) => JQ_READING_WORDS.test(word) || JQ_FILTER_FILE_OPTIONS.test(word));
  if (program === "date") return dateCommandIsReadOnly(args);
  if (program === "tree") return operandsWithReadingOptions("tree", args) !== null;
  if (program === "uniq") return uniqCommandIsReadOnly(args);
  if (program === "rg") return rgCommandIsReadOnly(args);
  if (GREP_PROGRAMS.has(program)) return grepCommandIsReadOnly(args);
  // Windows' own `sort.exe in /O out` writes `out`, and `/R/O` may be two options.
  if (program === "sort") {
    const mayBeWindowsSort = dialect === "powershell" || /\.exe$/i.test(words[0]!.text);
    return operandsWithReadingOptions("sort", args)?.every((word) => !mayBeWindowsSort || !/^\/(.*\/)?o/i.test(word)) ?? false;
  }
  if (program === "sed") return sedCommandIsReadOnly(args);
  if (program === "strings") return stringsCommandIsReadOnly(args);
  if (READ_ONLY_PROGRAMS.has(program)) return true;
  return dialect === "powershell" && POWERSHELL_READ_ONLY_PROGRAMS.has(program);
}

export function shellCommandIsReadOnly(
  command: unknown,
  dialect: ReadOnlyShellDialect = "bash",
  options: ReadOnlyShellOptions = {},
): boolean {
  return typeof command === "string" && Boolean(command.trim())
    && segmentsAreReadOnly(splitCommand(command, dialect), dialect, options);
}

function segmentsAreReadOnly(segments: Segment[] | null, dialect: ReadOnlyShellDialect, options: ReadOnlyShellOptions): boolean {
  if (!segments || segments.length === 0) return false;
  if (dialect === "powershell" && listingPipedIntoFileSearch(segments)) return false;
  const start = options.cwd ?? options.startsIn ?? "";
  const root = options.root ?? start;
  if (dialect === "powershell" || process.platform === "win32") {
    const places = [start, ...segments.flatMap((words) => words.slice(1).map((word) => word.text))];
    if (places.some((place) => WINDOWS_SHARE.test(place) && !(root && isPathInside(place, root)))) return false;
  }
  if (startsInsideAdeData(start, root) || climbsInsideAdeData(start, segments)) return false;
  // The folder is judged like the start of a walk: `/`, `/proc` and a process's folder are refused.
  if (namesProcessData("rg", start) || climbsInsideProcessData(start, segments)) return false;
  if ((start && reachesPastItsText(start, root, segments)) || gitDiffWalksFolders(segments, options)) return false;
  return segments.every((words) => segmentIsReadOnly(words, dialect, options));
}

/**
 * `gci -Recurse | Select-String token`: the search opens every file the
 * listing names, also through pass-through stages (`| select -First 5 | sls`).
 */
function listingPipedIntoFileSearch(segments: Segment[]): boolean {
  let listed = false;
  for (const words of segments) {
    if (!words.piped) listed = false;
    const program = programName(words[0]) ?? "";
    if (listed && POWERSHELL_FILE_SEARCH_PROGRAMS.has(program)) return true;
    if (POWERSHELL_LISTING_PROGRAMS.has(program)) listed = true;
  }
  return false;
}

/** Whether a line that `cmd.exe` may run only reads there too. PowerShell's rules know Windows' programs. */
function cmdLineIsReadOnly(command: string, options: ReadOnlyShellOptions): boolean {
  return segmentsAreReadOnly(splitForCmd(command), "powershell", options);
}

/**
 * The same check when the shell that will run the command is not known (a
 * Cursor or OpenCode shell tool). On Windows it may be PowerShell, `cmd.exe` or
 * a POSIX shell, and they split a command differently (`a\;b` is one word to
 * bash and two commands to PowerShell), so the command must read under each.
 */
export function shellCommandIsReadOnlyOnPlatform(
  command: unknown,
  platform: NodeJS.Platform = process.platform,
  options: ReadOnlyShellOptions = {},
): boolean {
  if (!shellCommandIsReadOnly(command, "bash", options)) return false;
  return platform !== "win32"
    || (shellCommandIsReadOnly(command, "powershell", options) && cmdLineIsReadOnly(command as string, options));
}

const POSIX_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash"]);
const POWERSHELLS: ReadonlySet<string> = new Set(["powershell", "pwsh"]);

/** `-c`, `-lc`, `-l -c`: flags only, one of them `c`. */
function posixShellRunsScript(options: string[]): boolean {
  return options.every((option) => /^-[a-z]+$/.test(option)) && options.some((option) => option.includes("c"));
}

/** `-NoProfile -ExecutionPolicy Bypass -Command`: known switches, ending in `-Command`. */
function powerShellRunsScript(options: string[]): boolean {
  const last = options[options.length - 1] ?? "";
  if (!/^-(command|c)$/i.test(last)) return false;
  for (let i = 0; i < options.length - 1; i += 1) {
    const option = options[i]!;
    if (/^-(noprofile|nop|nologo|noninteractive|noni)$/i.test(option)) continue;
    if (/^-(executionpolicy|ep)$/i.test(option) && /^(bypass|remotesigned|unrestricted)$/i.test(options[i + 1] ?? "")) {
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

/** The shell a command line runs and the words after it, or null when the line is not one shell invocation. */
function shellInvocation(command: string, dialect: ReadOnlyShellDialect, platform: NodeJS.Platform): { shell: string; words: Segment } | null {
  const segments = splitCommand(command, dialect);
  const words = segments?.length === 1 ? segments[0]! : [];
  const shell = programName(words[0], platform === "win32" ? TRUSTED_WINDOWS_SHELL : TRUSTED_SHELL) ?? "";
  return POSIX_SHELLS.has(shell) || POWERSHELLS.has(shell) ? { shell, words: words.slice(1) } : null;
}

/**
 * The same check for a command line that may be a shell invocation, as a
 * provider reports it in an approval (`bash -lc "git log"`,
 * `powershell.exe -NoProfile -Command "ade linear issue ADE-296"`). The inner
 * script is judged in the dialect of the shell that runs it; a command line
 * that is not a shell invocation is judged as `shellCommandIsReadOnlyOnPlatform`.
 *
 * On Windows the shell that reads the outer line is not known either. A `\"`
 * ends the script in PowerShell and `cmd.exe`, so what follows runs there.
 */
export function shellInvocationIsReadOnly(
  command: unknown,
  platform: NodeJS.Platform = process.platform,
  options: ReadOnlyShellOptions = {},
): boolean {
  if (typeof command !== "string" || !command.trim()) return false;
  const run = shellInvocation(command, "bash", platform);
  if (!run) return shellCommandIsReadOnlyOnPlatform(command, platform, options);
  if (platform === "win32") {
    const other = shellInvocation(command, "powershell", platform);
    if (other?.shell !== run.shell || other.words.length !== run.words.length) return false;
    if (other.words.some((word, index) => word.text !== run.words[index]!.text)) return false;
  }
  if (run.words.some((word) => word.unsafe)) return false;
  const flags = run.words.slice(0, -1).map((word) => word.text);
  const script = run.words.at(-1)?.text;
  if (!script || flags.length === 0) return false;
  const posix = POSIX_SHELLS.has(run.shell);
  if (!(posix ? posixShellRunsScript(flags) : powerShellRunsScript(flags))) return false;
  return shellCommandIsReadOnly(script, posix ? "bash" : "powershell", options)
    && (platform !== "win32" || cmdLineIsReadOnly(script, options));
}
