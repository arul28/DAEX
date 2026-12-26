import { MACHINE_PROJECT_ALIAS_PRIMARIES } from "../../lib/cliRequest";
import { CLOUD_LANE_MACHINE } from "../../../../desktop/src/shared/cloudLaneLaunch";
import {
  isCloudLaneSubcommand,
  redactedCommandForLog,
  splitCommandLine,
} from "./remoteMcpCommandPolicy";

/**
 * Pure `daex` CLI argument inspection and rewriting helpers for ADE MCP:
 * command logging, legacy `ade` forwarding, machine-agnostic turn-1 skill/help
 * detection, and hoisting `--machine <target>` into MCP machine routing.
 */

export const TOOL_NAME = "daex";
export const LEGACY_TOOL_NAME = "ade";

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function extractDaexWords(input: Record<string, unknown>): string[] | null {
  if (Array.isArray(input.args)) {
    const words: string[] = [];
    for (const item of input.args) {
      if (typeof item !== "string") return null;
      words.push(item);
    }
    return words;
  }
  if (input.args === undefined && typeof input.command === "string") {
    return splitCommandLine(input.command);
  }
  return null;
}

/** Value-taking CLI options skipped when locating the positional subcommand (e.g. `cloud --machine-key k resize`). */
const SUBCOMMAND_OPTION_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--machine",
  "--machine-key",
  "--machine-project",
  "--clone-dir",
  "--clone-path",
  "--project",
  "--lane",
  "--session",
  "--launch-id",
  "--size",
  "--shape",
  "--type",
  "--memory",
  "--os",
  "--why",
  "--provider",
  "--model",
  "--from",
  "--on",
  "--branch-name",
  "--existing-branch",
  "--name",
  "--origin",
  "--disk",
  "--free",
  "--need-free",
  "--timeout-ms",
  "--socket",
  "--dir",
  "--cwd",
  "-C",
]);

function commandAndSubcommand(words: readonly string[]): { cmd: string; sub: string } {
  const start = words[0] === "daex" || words[0] === "ade" ? 1 : 0;
  const cmd = words[start] ?? "";
  // Skip leading flags and their values (e.g. `cloud --machine-key k resize`)
  // so the subcommand is resolved consistently regardless of flag order.
  let sub = "";
  for (let i = start + 1; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === "--") break;
    if (VALUE_FLAGS_SKIP.has(word) || SUBCOMMAND_OPTION_VALUE_FLAGS.has(word)) {
      i += 1;
      continue;
    }
    if (word.startsWith("-")) continue;
    sub = word;
    break;
  }
  return { cmd, sub };
}

export function isProjectsCloneCall(input: Record<string, unknown>): boolean {
  const words = extractDaexWords(input);
  if (!words) return false;
  const { cmd, sub } = commandAndSubcommand(words);
  return (cmd === "projects" || cmd === "project") && sub === "clone";
}

/** True only for new cloud lane launches (`chat create|launch`, `lanes create`), not brain-local `launch-status`/`launch-cancel`. */
function isCloudLaneStartSubcommand(cmd: string, sub: string): boolean {
  if (cmd === "chat" || cmd === "chats") return sub === "create" || sub === "launch";
  if (cmd === "lanes" || cmd === "lane") return sub === "create";
  return false;
}

/**
 * True when a `daex` tool call targets DAEX Cloud (`daex cloud ...` or a
 * `--machine cloud` lane command) and may block on a 5-minute approval card
 * plus cloud launch provisioning.
 */
export function isCloudApprovalTimeoutDaexCall(input: Record<string, unknown>): boolean {
  const words = extractDaexWords(input);
  if (!words || words.length === 0) return false;
  const { cmd, sub } = commandAndSubcommand(words);
  if (cmd === "cloud") return true;
  return isCloudLaneSubcommand(cmd, sub) && hasCloudMachineFlag(words);
}

/** True when `words` contains `--machine cloud` or `--machine=cloud` before `--`, ignoring free-text flag values. */
export function hasCloudMachineFlag(words: readonly string[]): boolean {
  const { cmd, sub } = commandAndSubcommand(words);
  const textTakesValue = (cmd === "chat" || cmd === "chats") && (sub === "send" || sub === "create" || sub === "ask" || sub === "note");
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === "--") break;
    if ((VALUE_FLAGS_SKIP.has(word) || (textTakesValue && word === "--text")) && i + 1 < words.length) {
      i += 1;
      continue;
    }
    if (word === `--machine=${CLOUD_LANE_MACHINE}`) return true;
    if (word === "--machine" && words[i + 1] === CLOUD_LANE_MACHINE) return true;
  }
  return false;
}

/**
 * Ensures `--machine cloud` is present in `daex` tool arguments (inserted
 * before any `--` terminator). Leaves unparseable `command` strings untouched
 * so the caller's command validator reports the exact syntax error.
 */
export function withCloudMachineFlag(input: Record<string, unknown>): Record<string, unknown> {
  const words = extractDaexWords(input);
  if (!words) return input;
  if (hasCloudMachineFlag(words)) return input;
  const termIndex = words.indexOf("--");
  const nextWords = termIndex >= 0
    ? [...words.slice(0, termIndex), "--machine", CLOUD_LANE_MACHINE, ...words.slice(termIndex)]
    : [...words, "--machine", CLOUD_LANE_MACHINE];
  const { command: _cmd, ...rest } = input;
  return { ...rest, args: nextWords };
}

/** Cloud subcommands that act on the local cloud computer rather than account-wide. */
const CLOUD_LOCAL_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "prepare-stop", "unfreeze", "push-work", "work-state", "save-for-rest", "messages", "adopt-scouts", "recommend",
]);

function hasFlag(words: readonly string[], names: readonly string[]): boolean {
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === "--") break;
    if (VALUE_FLAGS_SKIP.has(word)) {
      i += 1;
      continue;
    }
    for (const name of names) {
      if (word === name || word.startsWith(`${name}=`)) return true;
    }
  }
  return false;
}

/**
 * Built-in `daex` CLI commands that read DAEX's own bundled help or skills, or
 * target account-wide DAEX Cloud state (not one specific machine), so they
 * answer the same from any machine (no `machine` required on turn 1).
 */
export function isMachineAgnosticDaexCall(input: Record<string, unknown>): boolean {
  const words = extractDaexWords(input);
  if (!words || words.length === 0) return false;
  const { cmd, sub } = commandAndSubcommand(words);
  // Account-wide DAEX Cloud reads/writes work from any signed-in brain.
  // Bare `daex cloud` defaults to `cloud status`.
  if (cmd === "cloud") {
    const effectiveSub = sub || "status";
    if (CLOUD_LOCAL_ONLY_SUBCOMMANDS.has(effectiveSub)) return false;
    // `cloud resize --free|--need-free|--disk` grows the local cloud computer's disk, so it needs `machine`.
    if (effectiveSub === "resize" && hasFlag(words, ["--free", "--need-free", "--disk"])) return false;
    // `cloud project` without `--origin`/`--project` inspects the local checkout.
    if (effectiveSub === "project" && !hasFlag(words, ["--origin", "--project"]) && !nonEmptyString(input.project)) return false;
    return true;
  }
  // `--machine cloud` lane starts target DAEX Cloud, not one existing computer.
  // `launch-status` and `launch-cancel` remain machine-scoped because launch
  // records live on the brain that started the launch.
  if (isCloudLaneStartSubcommand(cmd, sub) && hasCloudMachineFlag(words)) {
    return true;
  }
  if (nonEmptyString(input.project)) return false;
  if (cmd === "help" || cmd === "version") return true;
  if ((cmd === "skill" || cmd === "skills") && (sub === "list" || sub === "show" || (!sub && hasFlag(words, ["--help", "-h"])))) {
    return true;
  }
  return false;
}

/** Flags whose following argv token is a free-text value (never treat that value as `--machine`). */
const VALUE_FLAGS_SKIP: ReadonlySet<string> = new Set([
  "--prompt",
  "--message",
  "--note",
  "--title",
  "--reason",
  "--body",
  "--query",
  "--question",
  "--summary",
  "--description",
  "--value",
  "--content",
  "--input-json",
  "--input",
  "--answer",
  "--caption",
  "--heading",
  "-m",
]);

/** Flags that depend on CLI-side `--machine` targeting (decline hoisting when any is present). */
const DEPENDENT_MACHINE_FLAGS: ReadonlySet<string> = new Set([
  "--all-machines",
  "--no-wake",
]);

/**
 * Extracts a single `--machine <target>` (or `--machine=<target>`) flag from the
 * `daex` tool's args/command so it routes through MCP's normal `machine` forwarding
 * (same token + policy checks) instead of bouncing for a wasted round trip.
 * Leaves `--machine cloud` on cloud-lane commands untouched.
 */
export function hoistCliMachineFlag(input: Record<string, unknown>): { machine: string; rest: Record<string, unknown> } | null {
  const words = extractDaexWords(input);
  if (!words || words.length === 0) return null;
  const { cmd, sub } = commandAndSubcommand(words);
  const textTakesValue = (cmd === "chat" || cmd === "chats") && (sub === "send" || sub === "create" || sub === "ask" || sub === "note");
  let foundMachine = nonEmptyString(input.machine);
  const routing: Record<string, unknown> = {};
  const projectAlias = MACHINE_PROJECT_ALIAS_PRIMARIES.has(cmd);
  if (["chat", "chats", "work"].includes(cmd) && (sub === "handoff" || sub === "move")) return null;
  const stripped: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--") {
      stripped.push(...words.slice(index));
      break;
    }
    if ((VALUE_FLAGS_SKIP.has(word) || (textTakesValue && word === "--text")) && index + 1 < words.length) {
      stripped.push(word, words[index + 1]!);
      index += 1;
      continue;
    }
    const flagName = word.startsWith("--") && word.includes("=") ? word.slice(0, word.indexOf("=")) : word;
    if (DEPENDENT_MACHINE_FLAGS.has(flagName)) {
      return null;
    }
    if (word === "--clone") {
      routing.clone = true;
      continue;
    }
    if (flagName === "--machine-project" || (projectAlias && flagName === "--project")
      || flagName === "--clone-dir" || flagName === "--clone-path") {
      const key = flagName.endsWith("project") ? "project" : "cloneDir";
      const value = word === flagName ? words[++index] : word.slice(flagName.length + 1);
      if (!value?.trim() || value.startsWith("--") || key in routing || key in input) {
        throw new Error("Pass one value for " + flagName + ".");
      }
      routing[key] = value;
      continue;
    }
    let machineValue: string | null = null;
    if (word === "--machine") {
      const next = words[index + 1];
      if (!next || next.startsWith("-")) return null;
      machineValue = next;
      index += 1;
    } else if (word.startsWith("--machine=")) {
      const value = word.slice("--machine=".length);
      if (!value) return null;
      machineValue = value;
    }
    if (machineValue !== null) {
      if (foundMachine !== null) return null;
      if (machineValue === CLOUD_LANE_MACHINE && isCloudLaneSubcommand(cmd, sub)) return null;
      foundMachine = machineValue;
      continue;
    }
    stripped.push(word);
  }
  if (!foundMachine || (input.machine && !Object.keys(routing).length)) return null;
  const { command: _command, ...withoutCommand } = input;
  return { machine: foundMachine, rest: { ...withoutCommand, ...routing, args: stripped } };
}

/** The `daex` tool's command for this computer's log; a typed tool's is logged where it runs. */
export function commandForLog(name: string, input: Record<string, unknown>): string {
  if (name !== TOOL_NAME) return "";
  const words = Array.isArray(input.args)
    ? input.args
    : typeof input.command === "string" ? splitCommandLine(input.command) : null;
  return Array.isArray(words) ? redactedCommandForLog(words.filter((word): word is string => typeof word === "string")) : "";
}

/**
 * The run tool as another machine is sent it. Released machines know only
 * the tool `ade` and strip only a leading `ade` from the command, and brains
 * are not behind the client minimum version, so a forwarded run-tool call
 * goes out as `ade` with a leading `daex` sent as `ade`. New machines map
 * `ade` to `daex`. Keep until the `ade` alias is dropped.
 */
export function forwardedCall(name: string, input: Record<string, unknown>): { name: string; arguments: Record<string, unknown> } {
  if (name !== TOOL_NAME) return { name, arguments: input };
  let args = input;
  if (Array.isArray(input.args)) {
    if (input.args[0] === "daex") args = { ...input, args: ["ade", ...input.args.slice(1)] };
  } else if (typeof input.command === "string" && /^\s*daex(?=\s|$)/.test(input.command)) {
    args = { ...input, command: input.command.replace(/^(\s*)daex/, "$1ade") };
  }
  return { name: LEGACY_TOOL_NAME, arguments: args };
}
