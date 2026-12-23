import { ADE_CLI_COMMAND_NAMES, ADE_CLI_NAME_SOURCE } from "../../../../desktop/src/shared/cliCommandNames";
import { PRODUCT_NAME_PATTERN } from "../../../../desktop/src/shared/brandNames";
import { parseCommandLine } from "../../../../desktop/src/shared/shell";
import { cliCommandWord } from "../../lib/cliGlobalArgs";
import { commandLineIsDevTestMachine } from "./devTestMachine";

/**
 * Whether the process listening on a sync port is a brain, told from what the
 * OS reports about it.
 *
 * The installed brain stops a process that matches here (`syncHostStartupLoop.ts`),
 * so the launched program decides, never a word somewhere in the line. Every
 * lane lives under `/.ade/worktrees/`: a matcher that looked for `ade` and then
 * `serve` anywhere took a lane's `workerd serve` for a stale brain and killed it
 * 1,653 times in four minutes (December 2026).
 */

/**
 * Every name the app's processes run under, any channel: the app (`ADE`), the
 * brain copy (`DAEX Brain`, `DAEX Alpha Brain`; `ADE Brain` before the rename,
 * `brainExecutable.ts` mode `brain-copy`), the helper (`ADE Helper`, mode
 * `helper`) and the CLI. Without them the lockless scan cannot see the service
 * that holds the sync port.
 */
const ADE_PROCESS_NAMES = ["ADE", "DAEX"].flatMap((product) => ["", " Beta", " Alpha"].flatMap((channel) => (
  ["", " Brain", " Helper"].map((role) => `${product}${channel}${role}`.toLowerCase())
))).concat(ADE_CLI_COMMAND_NAMES.flatMap((cli) => ["", "-beta", "-alpha"].map((channel) => `${cli}${channel}`.toLowerCase())));
/** lsof prints at most this many characters of a process name, with a space as `\x20`. */
const LSOF_COMMAND_WIDTH = 9;

/** The fallback for a listener whose command line `ps` could not give: its lsof process name alone. */
export function looksLikeAdeProcessName(processName: string): boolean {
  const name = processName.replace(/\\x20/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  if (!name) return false;
  if (ADE_PROCESS_NAMES.includes(name)) return true;
  // A cut-off name: `DAEX Brai` (or `DAEX\x20Br`) is `DAEX Brain`.
  return processName.length === LSOF_COMMAND_WIDTH && ADE_PROCESS_NAMES.some((known) => known.startsWith(name));
}

/** Programs that run the CLI's script: Node, and a development Electron as Node (`brainExecutable.ts`). */
const NODE_PROGRAMS: readonly string[] = ["node", "nodejs", "electron", "electron brain", "electron helper"];
/** Node options that take the next word as their value, so that word is not the script. */
const NODE_VALUE_OPTIONS: readonly string[] = [
  "-r", "--require", "--import", "--loader", "--experimental-loader",
  "-C", "--conditions", "--env-file", "--env-file-if-exists", "--watch-path",
];
/** The CLI's script in an install, a build and a checkout. Other tools ship a `cli.cjs` too, so its folder counts. */
const CLI_SCRIPT = /(?:^|[\\/])ade-cli[\\/](?:(?:dist[\\/])?cli\.cjs|src[\\/]cli\.ts)$/i;
/** The CLI's command file, run by Node through npm's link. Case-sensitive: a checkout's folder is often `ADE`. */
const CLI_COMMAND_FILE = new RegExp(String.raw`(?:^|[\\/])${ADE_CLI_NAME_SOURCE}(?:-beta|-alpha)?$`);

function programName(word: string): string {
  return word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.exe$/, "");
}

/** Whether these words launch the CLI, by its own executable or by its script, with `serve` as the command. */
function launchesServe(words: readonly string[]): boolean {
  const program = programName(words[0] ?? "");
  if (program === "env") {
    const command = words.findIndex((word, index) => index > 0 && !/^(?:-|\w+=)/.test(word));
    return command > 0 && launchesServe(words.slice(command));
  }
  const isAdeProgram = ADE_PROCESS_NAMES.includes(program);
  if (!isAdeProgram && !NODE_PROGRAMS.includes(program)) return false;
  let scriptIndex = 1;
  while (words[scriptIndex]?.startsWith("-")) {
    scriptIndex += NODE_VALUE_OPTIONS.includes(words[scriptIndex]!) ? 2 : 1;
  }
  const script = words[scriptIndex] ?? "";
  const isCliScript = CLI_SCRIPT.test(script)
    || CLI_COMMAND_FILE.test(script)
    // The app runs the script `ADE_CLI_JS` names, wherever it is.
    || (isAdeProgram && /(?:^|[\\/])cli\.cjs$/i.test(script));
  if (isCliScript) return cliCommandWord(words.slice(scriptIndex + 1)) === "serve";
  return isAdeProgram && cliCommandWord(words.slice(1)) === "serve";
}

/**
 * The words of a `ps` command line. `ps` prints no quotes, so a space inside a
 * path looks like the end of a word (`DAEX Brain`, `Application Support/fnm`).
 * An absolute path that ends in something a brain is launched with is read as
 * one word, up to a space that starts another path or an option.
 */
const POSIX_WORDS = new RegExp(
  String.raw`\/(?:(?!\s(?:\/|-+\w)).)*?(?:`
    + String.raw`\.app\/Contents\/(?:Frameworks\/[^/]+\.app\/Contents\/)?MacOS\/(?:${PRODUCT_NAME_PATTERN}(?: Beta| Alpha)?|Electron)(?: Brain| Helper)?`
    + String.raw`|\/bin\/(?:node|${ADE_CLI_NAME_SOURCE}(?:-beta|-alpha)?)`
    + String.raw`|\/ade-cli\/(?:(?:dist\/)?cli\.cjs|src\/cli\.ts)`
    + String.raw`|\.sock`
    + String.raw`)(?=\s|$)|\S+`,
  "gi",
);
const MAC_APP_EXECUTABLE = /\.app\/Contents\/MacOS\/[^/]+$/i;

/** The macOS check, on a `ps` command line. */
export function looksLikeAdeSyncHostProcess(commandLine: string): boolean {
  // A dev test machine is another machine with its own lease; never a conflict.
  if (commandLineIsDevTestMachine(commandLine)) return false;
  const words = commandLine.match(POSIX_WORDS) ?? [];
  if (launchesServe(words)) return true;
  // The app itself, no script to run: builds before the brain hosted sync in the app.
  const [program = "", ...args] = words;
  const name = programName(program);
  return MAC_APP_EXECUTABLE.test(program)
    && ADE_PROCESS_NAMES.includes(name)
    && !name.endsWith(" helper")
    && args.every((arg) => arg.startsWith("-"));
}

/**
 * An unquoted program path that holds a space (`C:\Program Files\nodejs\node.exe`),
 * read up to its `.exe` as CreateProcess does. A space before a drive, a quote or
 * an option starts the next word.
 */
const WINDOWS_UNQUOTED_PROGRAM = /^[a-z]:[\\/](?:(?!\s(?:[a-z]:[\\/]|"|-)).)*?\.exe(?=\s|$)/i;

/**
 * The Windows check, on a `Win32_Process` command line. Its arguments are
 * quoted (`"…\ADE.exe" "…\ade-cli\cli.cjs" "serve"`), so quotes split it.
 */
export function looksLikeAdeWindowsSyncHostProcess(commandLine: string): boolean {
  if (commandLineIsDevTestMachine(commandLine)) return false;
  const line = commandLine.trim();
  const program = WINDOWS_UNQUOTED_PROGRAM.exec(line)?.[0] ?? "";
  try {
    const words = parseCommandLine(line.slice(program.length), { platform: "win32" });
    return launchesServe(program ? [program, ...words] : words);
  } catch {
    // An unclosed quote: not a command line the brain is started with.
    return false;
  }
}
