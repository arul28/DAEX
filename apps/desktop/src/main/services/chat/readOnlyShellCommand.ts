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
import path from "node:path";
import { ADE_DIR_NAME_PATTERN } from "../../../shared/adeDirNames";
import { argvAlwaysShowsHelp } from "../../../../../ade-cli/src/cliHelpFlag";
import { looksLikeSocketPathOverride } from "../../../../../ade-cli/src/lib/cliGlobalArgs";
import { isPathInside } from "../shared/pathCompare";
import { DATA_FOLDER_NAMES, ShellFolders, TooManyPlacesError } from "./shellFolders";
import { argumentsFromCmd, lineForGitBash, FOLDER_PROGRAMS, posixShellRunsCli, powerShellMayRunOther, programName, splitCommand, splitForCmd, type ReadOnlyShellDialect, type Segment, type Word } from "./shellWords";

/**
 * `cwd` is the folder the command runs in. A link, a repository inside the
 * project, or `cat ../../secrets/x` from a lane's checkout (which is inside
 * DAEX's data folder) make a command do more than its text says, so a caller
 * that does not know the folder must refuse: an earlier `cd` can have moved a
 * shell that stays open. `root` is the chat's own folder (`cwd` when it is left
 * out): a `git diff` of two folders stays below it.
 *
 * `programs` narrows a check to commands whose every program is in it (and
 * still reads). Codex uses it to leave its sandbox only for the programs that
 * need to (`ade`, `gh`), never for a read the sandbox itself refused.
 */
export type ReadOnlyShellOptions = {
  cwd: string;
  root?: string;
  programs?: ReadonlySet<string>;
  /**
   * Refuse `ADE_OWN_STATUS` too, for a caller that allows nothing but reads. `"checkout-only"` is for
   * a Verify reviewer, which reads text that a stranger may have written. It refuses every `gh` and
   * DAEX command as well, which answer with what the person's own sign-in can see, and every path
   * that may lead out of `root`.
   */
  refuseOwnStatus?: boolean | "checkout-only";
};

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
 * An agent's reports about its own chat: the status line, the "Needs you"
 * flag, and a Lead ending a background wake without a reply. They change
 * nothing in the project, and a chat that is planning still owes them.
 */
const ADE_OWN_STATUS: ReadonlySet<string> = new Set(["chat note", "chat ask", "chat no-reply"]);
/**
 * The only options each report may carry; every other one is refused. The CLI
 * also reads `--session` (another chat's row), `--alert-parent` (wakes the
 * Lead), `--personal`, `--machine`, and `--arg` / `--input-json`, which set any
 * field at all, so a list of what to refuse would always miss one. `text`
 * options take a value (the report's own words).
 */
const ADE_OWN_STATUS_OPTIONS: Readonly<Record<string, { text: ReadonlySet<string>; flags: ReadonlySet<string>; words: boolean }>> = {
  "chat note": { text: new Set(["--note", "--text"]), flags: new Set(["--quiet-report", "--json"]), words: true },
  "chat ask": { text: new Set(["--question", "--message", "--text"]), flags: new Set(["--clear", "--json"]), words: true },
  // It takes no text, so any word after it is not a report of its own.
  "chat no-reply": { text: new Set(), flags: new Set(["--text", "--json"]), words: false },
};

/**
 * ADE CLI reads: `<group> <verb>` (`<group> <sub> <verb>` for `github`).
 * A help request is a read too, where the CLI itself reads it as help
 * (`argvAlwaysShowsHelp`). Anything not listed (comment, set-state, create,
 * send, run, ...) is refused.
 */
const READ_ONLY_ADE: ReadonlySet<string> = new Set([
  ...ADE_OWN_STATUS,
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
  // Not here: `--no-index` and `--untracked` search files that git does not track.
  "git grep": {
    short: /^-[acEFGhHiIlLnpPqrvwWz]*([ABCefm].*|\d+)?$/,
    long: ["cached", "recurse-submodules", "name-only", "files-with-matches", "files-without-match", "count", "line-number", "column", "ignore-case", "invert-match", "word-regexp", "extended-regexp", "basic-regexp", "perl-regexp", "fixed-strings", "heading", "break", "show-function", "function-context", "context", "after-context", "before-context", "max-count", "max-depth", "and", "or", "not", "all-match", "quiet", "color", "no-color", "text", "null", "full-name", "threads"],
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
/** Options that make a listing go through links it meets on its way, to names outside a checkout. GNU programs take a shortened `--dereference`, PowerShell any parameter. */
const POWERSHELL_THROUGH_LINKS = /^-fol/i;
const LISTS_THROUGH_LINKS: Readonly<Record<string, RegExp>> = {
  ls: /^(-[^-]*L|--de|-[Ff][Oo][Ll])/, du: /^(-[^-]*L|--de)/, find: /^-(L|follow)$/, tree: /^-[^-]*l/,
  "get-childitem": POWERSHELL_THROUGH_LINKS, gci: POWERSHELL_THROUGH_LINKS, dir: POWERSHELL_THROUGH_LINKS,
};
/** `gh auth status -t` prints the GitHub token. */
const GH_TOKEN_OPTIONS = /^(-[^-]*t|--show-token)/;
/**
 * jq words that read the environment, where tokens are, or a file named inside
 * the filter (`import ".ade/secrets/x" as $x`, and `"x" | modulemeta`, which shows
 * a part of the file in its error). The field `.env` is not one.
 */
const JQ_READING_WORDS = /(?<!(?:^|[^.])\.)\b(env|ENV|import|include|modulemeta)\b/;
/** jq options that take the filter, tests that hold filters, or the folder of modules from a place this check cannot see. */
const JQ_FILTER_FILE_OPTIONS = /^(-[^-]*[fL]|--from-file|--library-path|--run-tests)/;
/** `gh`'s own jq filter (`--jq env`, `-q env`). */
const GH_JQ_OPTIONS = /^(--jq|-[^-]*q)/;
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
 * or not. Only the last part of a glob decides that. A long glob, or one with
 * `[`, `\`, a control character, many braces, or a `/` or a `{` inside braces is
 * not judged.
 */
function rgGlobAdmitsDataFolder(glob: string): boolean {
  if (glob.startsWith("!")) return false;
  if (glob.length > 200 || glob.split("{").length > 4 || /[[\\\p{Cc}]|\{[^}]*[{/]/u.test(glob)) return true;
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
 * that starts above those folders reaches them as well. PowerShell takes `\`
 * for `/` on Linux too. In Git Bash on Windows
 * `/proc` also holds the registry and other names for every drive.
 */
function namesProcessData(program: string, word: string): boolean {
  const place = path.posix.normalize(word.replace(/^-[^=]*=/, "").replace(/\\/g, "/"));
  if (/(^|\/)(proc\/((self|thread-self|\d+|registry\w*|cygdrive)(\/|$)|sys\/(?!fs|kernel|net|vm))|environ\/?$)/i.test(place)) return true;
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
 * Whether `chat note`, `chat ask` or `chat no-reply` reports only on the chat
 * that runs it. The group must come first: an option before it can name
 * another project, socket or machine. After the verb, every word that starts
 * with `-` must be on that report's own list, also where it would be read as a
 * value, so no word can turn into a target the CLI reads and this check missed.
 */
function adeOwnStatusReportsOnlyItself(args: string[]): boolean {
  const [group, verb, ...rest] = args;
  const allowed = ADE_OWN_STATUS_OPTIONS[`${group} ${verb}`];
  if (!allowed) return false;
  // `chat ask --clear` takes a hand down and has no words of its own.
  const words = allowed.words && !rest.includes("--clear");
  return rest.every((word) => {
    if (!word.startsWith("-")) return words;
    if (allowed.flags.has(word) || allowed.text.has(word)) return true;
    const equals = word.indexOf("=");
    return equals > 0 && allowed.text.has(word.slice(0, equals));
  });
}

function adeCommandIsReadOnly(args: string[], refuseOwnStatus: boolean): boolean {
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
  // `ade search x --rebuild` writes the search index again.
  if (ADE_READ_ANY_ARGS.has(group)) return !args.some((word) => word.startsWith("--rebuild"));
  if (ADE_READ_BARE.has(group)) return !second;
  // `mcp servers add` and `mcp servers remove` ask the person for a change.
  if (group === "mcp" && third && third !== "list") return false;
  if (ADE_NESTED_GROUPS.has(group)) return Boolean(second && third && READ_ONLY_ADE.has(`${group} ${second} ${third}`));
  if (ADE_OWN_STATUS.has(`${group} ${second}`)) return !refuseOwnStatus && adeOwnStatusReportsOnlyItself(args);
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
 * link, or after a `cd` that failed, it does not end where its text says.
 */
function leavesFolder(place: string, options: ReadOnlyShellOptions): boolean {
  const name = place.replace(/\\/g, "/");
  if (/^~|(^|\/)\.{2,}(\/|$)/.test(name)) return true;
  if (!/^(\/|[A-Za-z]:)/.test(name)) return false;
  return !isPathInside(path.resolve(options.cwd, name), options.root ?? options.cwd);
}

/**
 * A folder of another computer, on Windows. Even a look at one sends the
 * person's sign-in to that computer, so it is refused before any look.
 */
const WINDOWS_SHARE = /(^(-[^=:]*[=:]|-[A-Za-z0-9]+)?|,)[\\/]{2}[^\\/\s]/;
/** Other names of a file or folder on Windows: a stream of it (`secrets::$DATA`), and a name of dots and spaces (`.. /x`). */
const WINDOWS_OTHER_NAME = /:\$[a-z]|(^|[\\/])(?!\.{1,2}([\\/]|$))[ ]*\.[. ]*([\\/]|$)/i;

/** Every word that can hold a path: the word, an option's value after its letter, a `=` or a `:`, and the items of a list. */
function placesIn(words: string[]): string[] {
  return words.flatMap((word) => {
    // `rg -nfsecrets/key` reads `secrets/key`; which letter takes the value is the program's to say.
    const cluster = /^-[A-Za-z0-9]+/.exec(word)?.[0].length ?? 0;
    const values = Array.from({ length: Math.max(0, cluster - 1) }, (_none, index) => word.slice(index + 2));
    const value = word.replace(/^-[^=:]*[=:]/, "");
    return [word, value, ...values, ...value.split(",")];
  });
}

/**
 * Whether `cd` looks for this place in a folder of `CDPATH` before the one where
 * the shell is. The shells of agents get the variable from DAEX. `sh` on macOS
 * does not move at all when no entry has the folder.
 */
function searchesElsewhereFirst(place: string): boolean {
  return !/^(\/|\.{1,2}(\/|$))/.test(place) && !/^(\.\/*)?(:|$)/.test(process.env.CDPATH ?? "");
}

/**
 * Whether the disk makes a command do more than its text says. It can run in a
 * folder that git takes for a repository, or go from outside DAEX's data to a
 * lane's checkout: an agent's shell can stay there, and nothing in the next
 * command shows that `cat ../../secrets/x` is a path into that data. Or a link
 * of the project leads to that data (`docs -> ../../secrets`) or a process's,
 * or, with `onlyInside`, anywhere outside `root`.
 */
function reachesPastItsText(start: string, root: string, segments: Segment[], dialect: ReadOnlyShellDialect | "cmd", disk: ShellFolders, onlyInside = false): boolean {
  const [realRoot = root] = disk.realPlaces(root, "");
  const leadsIntoData = (folder: string, place: string, within = realRoot): boolean =>
    disk.realPlaces(folder, place).some((real) => startsInsideAdeData(real, realRoot) || namesProcessData("", real) || (onlyInside && !isPathInside(real, within)));
  const namesData = (folder: string): boolean => [folder, ...disk.realPlaces(folder, "")].some((place) => ADE_DIR_ARGUMENT.test(place));
  // Many programs read the folder they run in when no argument names one.
  const refused = (folder: string): boolean => leadsIntoData(folder, "") || Boolean(disk.repository(folder).embedded);
  const outsideData = !namesData(start);
  if (refused(start)) return true;
  let folders = [start];
  // Where the shell can be when the commands so far end with one that worked, and with one that failed.
  let worked = [start];
  let failed: string[] = [];
  const union = (...lists: string[][]): string[] => [...new Set(lists.flat())];
  for (const [index, words] of segments.entries()) {
    const program = programName(words[0]) ?? "";
    const args = words.slice(1).map((word) => word.text);
    const places = placesIn(args);
    if (dialect === "cmd" && folders.some((folder) => disk.hasProgram(folder, words[0]?.text ?? ""))) return true;
    // Only a shell knows `~+`, `~-` and `~name`.
    if (places.some((place) => /^~[^\\/]/.test(place))) return true;
    // zsh can put a matching name in the place of `HEAD^` or `a#b`.
    if (words.some(({ globStart }) => globStart !== undefined && folders.some((folder) => disk.hasName(folder, globStart)))) return true;
    const movesShell = FOLDER_PROGRAMS.has(program);
    // A POSIX shell looks for a folder that is not here in other places (`CDPATH`, zsh's `CDABLE_VARS`).
    let current = words.joined === "&&" ? worked : words.joined === "||" && failed.length > 0 ? failed : union(worked, failed);
    let surelyMoves = false;
    if (movesShell && dialect === "bash") {
      if (args[0] !== undefined && (searchesElsewhereFirst(args[0]) || !current.every((folder) => disk.isFolder(folder, args[0]!)))) return true;
      // Bash runs each part of a pipe in a shell of its own, and macOS has a program `CD` that moves no shell.
      surelyMoves = args[0] !== undefined && words[0]!.text === "cd" && !words.piped && !segments[index + 1]?.piped;
      const next = surelyMoves ? disk.from(current, args[0]!) : disk.afterCd(current, args[0]);
      if (!next) return true;
      current = next.filter((folder) => disk.isFolder(folder, "."));
    }
    // A command after `||` does not run when the one before it worked, and one after `&&` when it failed.
    worked = words.joined === "||" ? union(worked, current) : current;
    failed = union(words.joined === "&&" ? failed : [], surelyMoves ? [] : current);
    const entered = movesShell ? disk.afterCd(folders, args[0]) : program === "git" ? foldersOfGit(folders, args, disk) : folders;
    if (!entered || entered.some(refused)) return true;
    // Git reads the files that its options name from the folder of its last `-C`, and `git blame` from the top of the checkout.
    const tops = program === "git" ? entered.flatMap((folder) => disk.repository(folder).top ?? []) : [];
    if ([...new Set([...folders, ...entered])].some((folder) => places.some((place) => leadsIntoData(folder, place)))) return true;
    // The checkout can hold `root` as one of its folders.
    if (tops.some((top) => places.some((place) => leadsIntoData(top, place, disk.realPlaces(top, "")[0] ?? top)))) return true;
    if (tops.some((top) => disk.hasIndexHook(top))) return true;
    if (gitSubcommand(args).rest[0] === "blame") {
      const opensData = (file: string): boolean => leadsIntoData(file, "") && !disk.isFolder(file, ".");
      if (tops.some((top) => disk.revisionFilesOf(top)?.some(opensData) ?? true)) return true;
    }
    const skipsFolders = GREP_PROGRAMS.has(program) && args.some((word) => word.startsWith(GREP_EXCLUDE_DIR));
    if (program === "rg" || skipsFolders) {
      const searched = new Set(folders.flatMap((folder) => ["", ...places].flatMap((place) => disk.realPlaces(folder, place))));
      const known = [realRoot, ...disk.realPlaces(start, ""), ...searched];
      if ([...searched].some((folder) => disk.ignoreFilesShowData(folder, known, skipsFolders))) return true;
      if (program === "rg" && [...searched].some((folder) => disk.linkedIgnoreFiles(folder)?.some((file) => leadsIntoData(file, "")) ?? true)) return true;
    }
    if (!movesShell) continue;
    if (outsideData && entered.some(namesData)) return true;
    folders = entered;
  }
  return false;
}

/** The folders a git command can run in after its `-C` options, or null when that is not known. */
function foldersOfGit(folders: string[], args: string[], disk: ShellFolders): string[] | null {
  return gitSubcommand(args).folders.reduce<string[] | null>((from, place) => from && disk.from(from, place), folders);
}

/** `git diff` options that never take the next word as their value (`-S main..x a b` compares `a` with `b`). */
const GIT_DIFF_FLAG = /^(--(stat|shortstat|numstat|summary|name-only|name-status|cached|staged|merge-base|raw|patch|check|quiet|exit-code|color|no-color|word-diff|no-ext-diff|no-renames|minimal|ignore-all-space|ignore-space-change|ignore-blank-lines)|--[a-z-]+=.*|-[pwbuRWaz]|-[UMCB]\d*)$/s;

/**
 * Whether a `git diff` can compare two folders instead of two revisions. It
 * then prints every file below them, the data folder's too, like `grep -r`.
 * Git does that for `--no-index`, and for any two paths, with or without a
 * `--`, when one is outside the repository or git sees no repository. That
 * needs both paths to exist, so two operands pass when one of them does not.
 * No operand may leave the chat's folder.
 */
function gitDiffWalksFolders(segments: Segment[], options: ReadOnlyShellOptions, disk: ShellFolders): boolean {
  let moved = !isPathInside(options.cwd, options.root ?? options.cwd);
  let folders = [options.cwd];
  for (const words of segments) {
    const program = programName(words[0]) ?? "";
    const args = words.slice(1).map((word) => word.text);
    if (FOLDER_PROGRAMS.has(program)) {
      const next = args[0] === undefined || leavesFolder(args[0], options) ? null : disk.afterCd(folders, args[0]);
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
      .filter((place) => place === "-" || disk.realPlaces(folder, place).length > 0).length >= 2;
    if (foldersOfGit(folders, args, disk)?.some(canCompare) ?? true) return true;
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

/** GitHub's own addresses, and a repository as `gh` takes it (`OWNER/REPO`). Any other can name another computer. */
const GITHUB_URL = /^https:\/\/(api\.)?github\.com\//i;
const GITHUB_REPOSITORY = /^(github\.com\/)?[\w.-]+\/[\w.-]+$/i;

/** Whether `gh` may send the request, and with it what the line holds, to a computer that is not GitHub's. */
function ghMayAskOtherHost(args: string[]): boolean {
  // The words of a search only go to GitHub.
  if (args[0] === "search") return false;
  return args.some((word, index) => {
    const before = args[index - 1] ?? "";
    const value = word.replace(/^--[a-z-]+=/, "");
    if ((before === "--hostname" || word.startsWith("--hostname=")) && value.toLowerCase() !== "github.com") return true;
    if (GITHUB_URL.test(value)) return false;
    if (value.includes("://") || /^[^\s/]*@[^\s/]*:/.test(value)) return true;
    const attached = /^-[^-]*?R=?(.+)$/.exec(word)?.[1];
    const isRepository = /^(--repo|-[^-]*R)$/.test(before) || word.startsWith("--repo=") || attached !== undefined
      || (args[0] === "repo" && index > 1 && value.includes("/"));
    return isRepository && !GITHUB_REPOSITORY.test(attached ?? value) && !GITHUB_URL.test(attached ?? value);
  });
}

function ghCommandIsReadOnly(args: string[]): boolean {
  if (ghMayAskOtherHost(args)) return false;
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
  const isVariable = words[0]!.text.startsWith("$");
  if (dialect === "bash" && isVariable && !posixShellRunsCli(words[0]!)) return false;
  // `HEAD` is a program of its own on Linux: it asks a web server. Only a cmdlet has capital letters.
  if (!isVariable && /^[^-]*[A-Z][^-]*$/.test(words[0]!.text)) return false;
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
  // On Windows the CLI is a batch file, and `cmd.exe` reads its arguments again: from PowerShell, `daex search "x&calc"` starts `calc`.
  const mayBeBatchFile = (dialect === "powershell" || process.platform === "win32") && (program === "ade" || /\.(cmd|bat)$/i.test(words[0]!.text));
  if (mayBeBatchFile && args.some((word) => /[&|<>^%"()\r\n]/.test(word))) return false;
  if (dialect === "powershell" && !POWERSHELL_NATIVE_PROGRAMS.has(program) && args.some(mayNamePowerShellProviderPath)) return false;
  if (dialect === "powershell" && words.piped && !POWERSHELL_NATIVE_PROGRAMS.has(program) && !POWERSHELL_PIPE_TARGETS.has(program)) return false;
  if (options.refuseOwnStatus === "checkout-only" && (program === "ade" || program === "gh")) return false;
  if (program === "ade") return !args.some((word) => WRITING_OPTIONS.test(word)) && adeCommandIsReadOnly(args, options.refuseOwnStatus === true);
  if (options.refuseOwnStatus === "checkout-only" && args.some((word) => LISTS_THROUGH_LINKS[program]?.test(word))) return false;
  // `-o` is "or" here.
  if (program === "find") return operandsWithReadingOptions("find", args) !== null;
  if (args.some((word) => WRITING_OPTIONS.test(word))) return false;
  if (program === "git") return gitCommandIsReadOnly(args);
  if (program === "gh") return ghCommandIsReadOnly(args);
  // `cd OLD NEW` (zsh) and `cd -Path:..` go to a folder that no argument names.
  // A `cd` without a folder goes home.
  if (FOLDER_PROGRAMS.has(program) && args.length === 0 && options.refuseOwnStatus === "checkout-only") return false;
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

/**
 * Whether a command may name a place outside `root`: a rooted path, a home folder, a `..` or a variable.
 * It judges the text, so it also refuses a search for such a word. `HEAD~1` and `main..next` are fine.
 */
function mayLeaveCheckout(command: string, windows: boolean, root: string): boolean {
  let text = command;
  for (const spelling of new Set([root, root.replace(/\\/g, "/"), root.replace(/^([a-z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`).replace(/\\/g, "/")])) {
    // The name that follows stays a relative path. `/repo-two` is not inside `/repo`.
    // Windows takes the folder's name in any case.
    if (spelling.length > 3) text = text.split(windows ? new RegExp(spelling.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : spelling).map((part, at) => (at && !/^(?:[\\/\s"']|$)/.test(part) ? `/${part}` : at ? part.replace(/^[\\/]/, "./") : part)).join("");
  }
  return /(?:^|[^\w.)\]}*@+-])[~/]|(?:^|\s)-\w+[~/]|(?:^|[^a-z])[a-z]:[\\/]|(?:^|[^\w%]|(?:^|\s)-\w+)[a-z]:(?![\s:]\S|:)|\.\.(?:[\\/\s"']|$)|\$[a-z_{(]|%\w+%/i.test(text.replace(/\/dev\/null\b/g, ""))
    || (windows && /(?:^|[\s"'=(,:])\\/.test(text));
}

/** The words a shell makes of a word's `{a,b}`, or null when there are too many to look at. */
function braceWords(word: string): string[] | null {
  const done: string[] = [];
  for (const queue = [word]; queue.length;) {
    if (done.length + queue.length > 64) return null;
    const next = queue.pop()!;
    const braces = /\{([^{}]*,[^{}]*)\}/.exec(next);
    if (!braces) done.push(next);
    else queue.push(...braces[1]!.split(",").map((part) => next.slice(0, braces.index) + part + next.slice(braces.index + braces[0].length)));
  }
  return done;
}

/** The same question for the words a shell makes of the command: quotes and `\\` gone, and a `..` that a pattern or `{.,}.` spells. */
const wordsMayLeaveCheckout = (segments: Segment[] | null, windows: boolean, root: string): boolean =>
  !segments || segments.some((words) => words.some(({ text, unsafe }) => {
    const spelled = braceWords(text);
    return !spelled || spelled.some((word) => mayLeaveCheckout(word, windows, root) || (unsafe && /(?:^|[\\/=:])\.[?*[]/.test(word)));
  }));

export function shellCommandIsReadOnly(
  command: unknown,
  dialect: ReadOnlyShellDialect,
  options: ReadOnlyShellOptions,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof command !== "string" || !command.trim()) return false;
  // A program of Windows itself reads `\x` as a place on the drive, whichever shell starts it.
  const windows = dialect === "powershell" || platform === "win32";
  if (options.refuseOwnStatus === "checkout-only" && mayLeaveCheckout(command, windows, options.root ?? options.cwd)) return false;
  const lines = [command];
  // More than one `bash.exe` can read the line.
  for (let next = command; dialect === "bash" && platform === "win32" && (next = lineForGitBash(next)) !== lines.at(-1);) lines.push(next);
  return lines.every((line) => {
    const segments = splitCommand(line, dialect);
    return segmentsAreReadOnly(segments, dialect, options)
      && !(options.refuseOwnStatus === "checkout-only" && wordsMayLeaveCheckout(segments, windows, options.root ?? options.cwd));
  });
}

function segmentsAreReadOnly(segments: Segment[] | null, dialect: ReadOnlyShellDialect, options: ReadOnlyShellOptions): boolean {
  if (!segments || segments.length === 0) return false;
  if (dialect === "powershell" && listingPipedIntoFileSearch(segments)) return false;
  const { cwd, root = cwd } = options;
  // Without a folder, every look at the disk below would start in DAEX's own.
  if (!path.isAbsolute(cwd)) return false;
  const args = segments.flatMap((words) => words.slice(1).map((word) => word.text));
  if (dialect === "powershell" || process.platform === "win32") {
    if ([cwd, ...args].some((place) => WINDOWS_SHARE.test(place) && !isPathInside(place, root))) return false;
    if (process.platform === "win32" && args.some((word) => WINDOWS_OTHER_NAME.test(word))) return false;
    // Windows starts a program in `secrets` when the folder is named `secrets.`.
    if (process.platform === "win32" && /[. ]([\\/]|$)|:\$/.test(path.resolve(cwd))) return false;
  }
  if (startsInsideAdeData(cwd, root) || climbsInsideAdeData(cwd, segments)) return false;
  // The folder is judged like the start of a walk: `/`, `/proc` and a process's folder are refused.
  if (namesProcessData("rg", cwd) || climbsInsideProcessData(cwd, segments)) return false;
  return segments.every((words) => segmentIsReadOnly(words, dialect, options)) && staysReadOnlyOnDisk([segments], dialect, options);
}

/** Whether a command stays a read when the disk is looked at, in each way that it can be split. */
function staysReadOnlyOnDisk(readings: Segment[][], dialect: ReadOnlyShellDialect | "cmd", options: ReadOnlyShellOptions): boolean {
  const { cwd, root = cwd } = options;
  const disk = new ShellFolders();
  try {
    return readings.every((segments) => !reachesPastItsText(cwd, root, segments, dialect, disk, options.refuseOwnStatus === "checkout-only") && !gitDiffWalksFolders(segments, options, disk));
  } catch (error) {
    if (error instanceof TooManyPlacesError) return false;
    throw error;
  }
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

/**
 * `node-pty` (Qwen) adds no quotes around a line that starts and ends with a `"`.
 * What is in quotes and what is not then change places for `bash.exe`, so
 * nothing in the line may start another command or show a variable, and a tab
 * can be a part of the program's name. Only the `$` of `"$DAEX_CLI_PATH"` at the
 * start stays a letter.
 */
function quotesCanSwap(command: string): boolean {
  const line = command.trim();
  return line.startsWith('"') && line.endsWith('"') && /[;&|<>$\t\r\n]/.test(line.slice(2));
}

/**
 * Whether a line that `cmd.exe` may run only reads there too. PowerShell's rules
 * know Windows' programs. An operator must be one to every shell: `cmd.exe` runs
 * what follows the `|` in `'a|b'`, and takes the one in `^|` for a letter. And it
 * starts a program of the project for `'git'`, because the `'` is in the name.
 */
function cmdLineIsReadOnly(command: string, options: ReadOnlyShellOptions): boolean {
  if (/\^["&|<>]/.test(command) || quotesCanSwap(command)) return false;
  const words = [splitCommand(command, "bash"), splitCommand(command, "powershell")].flatMap((segments) => segments?.flat() ?? []);
  if (words.some(({ text }) => /["&|<>]/.test(text))) return false;
  const readings = argumentsFromCmd(command);
  return !readings[0]!.some(([program]) => program?.text.includes("'"))
    && segmentsAreReadOnly(splitForCmd(command), "powershell", options)
    && staysReadOnlyOnDisk(readings, "cmd", options);
}

/**
 * The same check when the shell that will run the command is not known (a
 * Cursor or OpenCode shell tool). On Windows it may be PowerShell, `cmd.exe` or
 * a POSIX shell, and they split a command differently (`a\;b` is one word to
 * bash and two commands to PowerShell), so the command must read under each.
 */
export function shellCommandIsReadOnlyOnPlatform(
  command: unknown,
  platform: NodeJS.Platform,
  options: ReadOnlyShellOptions,
): boolean {
  if (!shellCommandIsReadOnly(command, "bash", options, platform)) return false;
  return platform !== "win32"
    || (shellCommandIsReadOnly(command, "powershell", options) && cmdLineIsReadOnly(command as string, options));
}

const POSIX_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash"]);
const POWERSHELLS: ReadonlySet<string> = new Set(["powershell", "pwsh"]);

/**
 * The same check for a shell that a setting names (Pi's `shellPath`). A POSIX
 * shell is judged as one. Any other name can be PowerShell or `cmd.exe`, on a
 * POSIX host too, and with no name the provider picks the shell itself.
 */
export function shellCommandIsReadOnlyInShell(
  command: unknown,
  shellPath: string | null,
  platform: NodeJS.Platform,
  options: ReadOnlyShellOptions,
): boolean {
  const name = (shellPath?.split(/[\\/]/).pop() ?? "").replace(/\.exe$/i, "").toLowerCase();
  if (POSIX_SHELLS.has(name)) return shellCommandIsReadOnly(command, "bash", options, platform);
  return shellCommandIsReadOnlyOnPlatform(command, platform, options)
    && (!shellPath || shellCommandIsReadOnly(command, "powershell", options));
}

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
 * `joinedArguments`: the line only shows the words of a program that starts with
 * no outer shell (Codex), so a script in `'…'` stays one word.
 */
export function shellInvocationIsReadOnly(
  command: unknown,
  platform: NodeJS.Platform,
  options: ReadOnlyShellOptions & { joinedArguments?: boolean },
): boolean {
  if (typeof command !== "string" || !command.trim()) return false;
  const run = shellInvocation(command, "bash", platform);
  if (!run) return shellCommandIsReadOnlyOnPlatform(command, platform, options);
  if (platform === "win32") {
    const other = shellInvocation(command, "powershell", platform);
    if (other?.shell !== run.shell || other.words.length !== run.words.length) return false;
    if (other.words.some((word, index) => word.text !== run.words[index]!.text)) return false;
    // `cmd.exe` runs what follows an operator of a script in `'…'`, and a `bash.cmd` of the project.
    const calls = argumentsFromCmd(command)[0]!;
    if (!options.joinedArguments && (/\^["&|<>]/.test(command) || quotesCanSwap(command) || calls.length !== 1 || calls[0]![0]!.text.includes("'") || !staysReadOnlyOnDisk([calls], "cmd", options))) return false;
  }
  if (run.words.some((word) => word.unsafe || word.globStart !== undefined)) return false;
  const flags = run.words.slice(0, -1).map((word) => word.text);
  const script = run.words.at(-1)?.text;
  if (!script || flags.length === 0) return false;
  const posix = POSIX_SHELLS.has(run.shell);
  if (!(posix ? posixShellRunsScript(flags) : powerShellRunsScript(flags))) return false;
  // `bash` can be the one of WSL or of Git, and each reads its arguments again in its own way.
  if (platform === "win32" && posix && !options.joinedArguments && /["'\\]/.test(script)) return false;
  return shellCommandIsReadOnly(script, posix ? "bash" : "powershell", options, platform)
    && (platform !== "win32" || cmdLineIsReadOnly(script, options));
}

/** A Lead's own report command: `chat no-reply`, or housekeeping (`chat note`, `chat lead-update`, a ledger record). */
type LeadStatusCommand = "no-reply" | "other";

/** Whether a command segment is one of the Lead's own reports to DAEX. */
function leadStatusCommand(words: Segment, dialect: ReadOnlyShellDialect): LeadStatusCommand | null {
  const [cli, group, verb] = words;
  if (programName(cli) !== "ade") return null;
  if (cli!.text.startsWith("$") && (dialect === "bash" ? !posixShellRunsCli(cli!) : powerShellMayRunOther(words))) return null;
  if (group?.text === "chat") {
    if (verb?.text === "no-reply") return "no-reply";
    if (verb?.text === "note" || verb?.text === "lead-update") return "other";
  }
  if (group?.text === "ledger" && (verb?.text === "record" || verb?.text === "log" || verb?.text === "add" || verb?.text === "update")) {
    return "other";
  }
  return null;
}

/** The script a shell wrapper runs and the dialect that runs it, or null when its flags or script cannot be trusted. */
function shellRunScript(run: { shell: string; words: Word[] }): { script: string; dialect: ReadOnlyShellDialect } | null {
  const flags = run.words.slice(0, -1).map((word) => word.text);
  const inner = run.words.at(-1);
  const posix = POSIX_SHELLS.has(run.shell);
  if (!inner || inner.unsafe || !flags.length || !(posix ? posixShellRunsScript(flags) : powerShellRunsScript(flags))) return null;
  return { script: inner.text, dialect: posix ? "bash" : "powershell" };
}

type LeadStatusReading =
  | { script: string; dialect: ReadOnlyShellDialect }
  | { cmd: Segment[] };

/** The first word and the rest of a wrapper line, without Bash eating Windows path backslashes. */
function wrapperStart(command: string): { word: string; rest: string } | null {
  const line = command.trimStart();
  const quote = line[0] === '"' || line[0] === "'" ? line[0] : null;
  if (quote) {
    const end = line.indexOf(quote, 1);
    if (end < 0) return null;
    const rest = line.slice(end + 1);
    if (rest.trim() && !/^\s/.test(rest)) return null;
    return { word: line.slice(1, end), rest: rest.trimStart() };
  }
  const match = /^(\S+)(\s[\s\S]*)$/.exec(line);
  if (!match) return null;
  return { word: match[1]!, rest: match[2]!.trimStart() };
}

/**
 * A Windows wrapper that the PowerShell splitter above refuses because its
 * script holds `"` (which Windows PowerShell passes to an inner program
 * unescaped). Keep the wrapper's first word raw (Bash would eat Windows path
 * backslashes) and read the rest as Bash keeps its quotes; callers check the
 * script both as written and with every `"` taken out, so a quote that would
 * become another command after PowerShell drops it is refused.
 */
function shellWrapperWithQuotes(command: string): { script: string; dialect: ReadOnlyShellDialect } | null {
  const start = wrapperStart(command);
  if (!start) return null;
  const shell = programName({ text: start.word, unsafe: false }, TRUSTED_WINDOWS_SHELL);
  if (!shell || (!POSIX_SHELLS.has(shell) && !POWERSHELLS.has(shell))) return null;
  const segments = splitCommand(`${shell} ${start.rest}`, "bash");
  const words = segments?.length === 1 ? segments[0]! : null;
  if (!words || words.piped || words.joined !== undefined) return null;
  return shellRunScript({ shell, words: words.slice(1) });
}

/** Commands a `cmd.exe` line runs for Lead-status checks: double quotes group, single quotes are letters, `^` escapes. */
function splitForCmdStatus(command: string): Segment[] | null {
  // `%NAME%` expands before cmd splits the line, so its value can inject a command after no-reply.
  if (/%[^%\s:]+(:([~*][^%]*|[^%]*=[^%]*)?)?%/.test(command)) return null;
  const segments: Segment[] = [];
  let words: Segment = [];
  let word = "";
  let wordStarted = false;
  let quoted = false;
  const endWord = (): void => {
    if (!wordStarted) return;
    words.push({ text: word, unsafe: words.length === 0 && word.startsWith("$") });
    word = "";
    wordStarted = false;
  };
  const endSegment = (): void => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    if (char === '"') {
      quoted = !quoted;
      wordStarted = true;
      continue;
    }
    if (quoted) {
      word += char;
      continue;
    }
    if (char === "^") {
      const next = command[i + 1];
      if (!next || next === "\n" || next === "\r") return null;
      word += next;
      wordStarted = true;
      i += 1;
      continue;
    }
    if (char === "\r" || char === "\n") {
      if (char === "\r" && command[i + 1] === "\n") i += 1;
      endSegment();
      continue;
    }
    if (char === "&") {
      const prev = command[i - 1] ?? "";
      const digit = command[i + 1] ?? "";
      const after = command[i + 2] ?? "";
      // `2>&1` and `>&2` duplicate a stream; they are not command separators.
      if (prev === ">" && (digit === "1" || digit === "2") && (!after || /[\s&|]/.test(after))) {
        word += char;
        wordStarted = true;
        continue;
      }
      if (digit === "&") i += 1;
      endSegment();
      continue;
    }
    if (char === "|") {
      if (command[i + 1] === "|") i += 1;
      endSegment();
      continue;
    }
    if (char === ">") {
      // `2>&1` and `>&2` duplicate a stream; they are not command separators.
      const stream = /^>&[12](?=[\s&|]|$)/.exec(command.slice(i));
      if (stream) {
        word += stream[0];
        wordStarted = true;
        i += stream[0].length - 1;
        continue;
      }
      return null;
    }
    if (char === "<") return null;
    if (char === " " || char === "\t") {
      endWord();
      continue;
    }
    word += char;
    wordStarted = true;
  }
  if (quoted) return null;
  endSegment();
  return segments;
}

/** The scripts a command line runs, in the dialect that runs each, or null when a shell wrapper cannot be trusted. */
function leadStatusScripts(command: string, platform: NodeJS.Platform, dialect?: ReadOnlyShellDialect): LeadStatusReading[] | null {
  const run = shellInvocation(command, dialect ?? (platform === "win32" ? "powershell" : "bash"), platform);
  if (run) {
    const script = shellRunScript(run);
    return script ? [script] : null;
  }
  if (platform === "win32" && dialect !== "bash") {
    const wrapped = shellWrapperWithQuotes(command);
    if (wrapped) {
      const readings: LeadStatusReading[] = [wrapped];
      if (wrapped.script.includes('"')) readings.push({ ...wrapped, script: wrapped.script.replace(/"/g, "") });
      return readings;
    }
    if (dialect) return [{ script: command, dialect }];
    const cmd = splitForCmdStatus(command);
    if (!cmd) return null;
    return [{ script: command, dialect: "bash" }, { script: command, dialect: "powershell" }, { cmd }];
  }
  return [{ script: command, dialect: dialect ?? "bash" }];
}

/** Whether every segment is one of the Lead's own reports, with an optional single leading `cd`. */
function reportsAreOnlyLeadStatus(segments: Segment[], dialect: ReadOnlyShellDialect): boolean {
  if (segments.length === 0) return false;
  const reports = segments[0]?.[0]?.text === "cd" && segments[0].length === 2 ? segments.slice(1) : segments;
  return reports.length > 0 && reports.every((words) => leadStatusCommand(words, dialect) !== null);
}

/**
 * Whether a command, as a provider reports it, is nothing but a Lead's own
 * reports (`chat no-reply`, `chat note`, `chat lead-update` or a `ledger`
 * record): an optional `cd <path>` first, then one or more of them, joined by
 * `&&`, `;` or a newline. A shell wrapper (`/bin/zsh -lc '…'`, which Codex puts
 * around every command) is opened. Any other operator, a redirection, a
 * substitution, another program or a line that can't be read is a no. With no
 * wrapper or provider-supplied shell on Windows, check all possible shells.
 */
export function commandIsOnlyLeadStatus(command: string, platform: NodeJS.Platform = process.platform, dialect?: ReadOnlyShellDialect): boolean {
  const scripts = leadStatusScripts(command, platform, dialect);
  return scripts !== null && scripts.every((reading) => (
    "cmd" in reading
      ? reportsAreOnlyLeadStatus(reading.cmd, "bash")
      : scriptIsOnlyLeadStatus(reading.script, reading.dialect)
  ));
}

/**
 * Whether a command's own last step is a Lead's `chat no-reply`, with only
 * housekeeping reports after it (`chat note`, `chat lead-update`, a ledger
 * record, another no-reply). Whatever came before it ran before the no-reply
 * was called, and nothing is left after it that could be news: the command's
 * own exit is not later work. A shell wrapper is opened the same way as
 * `commandIsOnlyLeadStatus`.
 */
export function commandEndsWithLeadNoReply(command: string, platform: NodeJS.Platform = process.platform, dialect?: ReadOnlyShellDialect): boolean {
  const scripts = leadStatusScripts(command, platform, dialect);
  return scripts !== null && scripts.every((reading) => (
    "cmd" in reading ? cmdAllowsLeadNoReply(reading.cmd) : scriptEndsWithLeadNoReply(reading.script, reading.dialect)
  ));
}

// A prefix like `env daex chat no-reply` or `bash -c 'daex chat "no-reply"'`
// may already have silenced the turn. A mention can veto attribution, never
// establish it. Searches and reports can discuss the command as plain text.
function segmentMayRunLeadNoReply(words: Segment, dialect: ReadOnlyShellDialect): boolean {
  const status = leadStatusCommand(words, dialect);
  if (status) return status === "no-reply";
  const program = programName(words[0]);
  if (program === "echo" || program === "printf" || program === "grep") return false;
  if (program === "rg" && !words.some((word) => word.text.startsWith("--pre"))) return false;
  const text = words.map((word) => word.text).join(" ").replace(/['"\\]/g, "");
  return /\bchat\s+no-reply\b/i.test(text);
}

/**
 * Whether a command may run a Lead's `chat no-reply` anywhere (trailing or
 * not), or cannot be read well enough to rule it out. Used only to keep a
 * different running command from being mistaken for the no-reply caller.
 */
export function commandMayRunLeadNoReply(command: string, platform: NodeJS.Platform = process.platform, dialect?: ReadOnlyShellDialect): boolean {
  const scripts = leadStatusScripts(command, platform, dialect);
  if (scripts === null) return true;
  return scripts.some((reading) => {
    if ("cmd" in reading) return reading.cmd.some((words) => segmentMayRunLeadNoReply(words, "bash"));
    const segments = splitCommand(reading.script, reading.dialect);
    return segments === null || segments.some((words) => segmentMayRunLeadNoReply(words, reading.dialect));
  });
}

function scriptIsOnlyLeadStatus(script: string, dialect: ReadOnlyShellDialect): boolean {
  if (/[<>]/.test(script)) return false;
  const segments = splitCommand(script, dialect);
  if (!segments || segments.length === 0) return false;
  // Sequential reports only: `&&`, `;` or a newline between them, never a pipe or `||`.
  if (segments.some((words, index) => words.piped || words.joined === "||" || (index === 0 && words.joined !== undefined))) return false;
  return reportsAreOnlyLeadStatus(segments, dialect);
}

function cmdAllowsLeadNoReply(segments: Segment[]): boolean {
  const noReply = segments.findIndex((words) => leadStatusCommand(words, "bash") === "no-reply");
  // Bash and PowerShell must both see a trailing no-reply. cmd.exe treats
  // semicolons as literal, so it can only veto if it could have made the call.
  if (noReply < 0) return true;
  if (segments.slice(0, noReply).some((words) => segmentMayRunLeadNoReply(words, "bash"))) return false;
  return segments.slice(noReply + 1).every((words) => leadStatusCommand(words, "bash") !== null);
}

function scriptEndsWithLeadNoReply(script: string, dialect: ReadOnlyShellDialect): boolean {
  const segments = splitCommand(script, dialect);
  if (!segments || segments.length === 0) return false;
  // The first no-reply is the one that can silence the turn: real work or a
  // non-housekeeping command after it (even before a later no-reply) is news.
  const noReply = segments.findIndex((words) => segmentMayRunLeadNoReply(words, dialect));
  if (noReply < 0 || segments[noReply]!.piped || leadStatusCommand(segments[noReply]!, dialect) !== "no-reply") return false;
  return segments.slice(noReply + 1).every((words) => !words.piped && leadStatusCommand(words, dialect) !== null);
}
