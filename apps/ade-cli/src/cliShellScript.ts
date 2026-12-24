import fs from "node:fs";
import { commandArrayToLine, resolveCanonicalCommandLineLaunch } from "../../desktop/src/shared/shell";
import { CliUsageError, readAllStdinSync, readFlag, readValue } from "./cli";
import { resolveCliPathArg } from "./lib/cliRequest";

const SHELL_SCRIPT_MAX_BYTES = 1_000_000;

export function shellEscapeToken(value: string): string {
  if (!value.length) return "''";
  if (/^[a-zA-Z0-9_./:=@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * The words after `shell start --` as the line the brain types in a terminal.
 *
 * PowerShell, cmd and Git Bash quote differently, and only the brain knows
 * which one opened, so a Windows brain quotes the words again for that shell.
 * It can do so only for a line it can read back, which is `commandArrayToLine`'s
 * exact form: it typed any other line as it came, single quotes and all, which
 * PowerShell and cmd misread. A line it could not read back (`NAME=value cmd`)
 * keeps single quotes: `"\$(x)"` is inert in sh and runs `x` in PowerShell.
 */
export function shellStartLine(argv: readonly string[], options: { windows: boolean }): string {
  if (options.windows) {
    const line = commandArrayToLine([...argv], { platform: "linux" });
    const launch = resolveCanonicalCommandLineLaunch(line);
    if (launch && !launch.env) return line;
  }
  return argv.map(shellEscapeToken).join(" ");
}

/**
 * The script `shell start` runs: `-c "<text>"`, `--script-file <path>`, or
 * `--stdin`. The last two hand the same text to the same place as `-c`, but
 * no argument carries it: `daex.cmd` on Windows drops the double quotes in an
 * argument and cuts it at its first line break.
 */
export function readShellStartScript(args: string[], hasTrailingCommand: boolean): string | null {
  const inline = readValue(args, ["--command", "-c"]);
  const file = readValue(args, ["--script-file"]);
  const fromStdin = readFlag(args, ["--stdin"]);
  if (file == null && !fromStdin) return inline;
  const given = [
    ...(hasTrailingCommand ? ["-- <command>"] : []),
    ...(inline != null ? ["-c"] : []),
    ...(file != null ? ["--script-file"] : []),
    ...(fromStdin ? ["--stdin"] : []),
  ];
  if (given.length > 1) throw new CliUsageError(`shell start runs one command: pass only one of ${given.join(", ")}.`);
  if (file != null && !file.trim()) throw new CliUsageError("--script-file needs the path of a script.");
  let text: string;
  if (fromStdin || file === "-") {
    if (process.stdin.isTTY) {
      throw new CliUsageError("shell start --stdin reads a piped script, and nothing is piped here. Pass --script-file <path> instead.");
    }
    text = readAllStdinSync({ maxBytes: SHELL_SCRIPT_MAX_BYTES, label: "shell start --stdin" });
  } else {
    try {
      text = fs.readFileSync(resolveCliPathArg(file!), "utf8");
    } catch (error) {
      throw new CliUsageError(`Could not read --script-file '${file}': ${error instanceof Error ? error.message : String(error)}`);
    }
    if (Buffer.byteLength(text, "utf8") > SHELL_SCRIPT_MAX_BYTES) {
      throw new CliUsageError(`--script-file must be ${SHELL_SCRIPT_MAX_BYTES} bytes or fewer.`);
    }
  }
  // Windows editors and PowerShell 5 start a UTF-8 file with a byte-order mark.
  const script = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!script) throw new CliUsageError(`${fromStdin ? "--stdin" : "--script-file"} is empty; there is nothing to run.`);
  if (script.includes("\0")) throw new CliUsageError(`${fromStdin ? "--stdin" : "--script-file"} holds binary data, not a script.`);
  return script;
}
