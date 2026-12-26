/**
 * Launch-argument rewrites for a tracked agent CLI, applied at the PTY spawn
 * (`ptyService.ts`) to the launch the builder made (`shared/cliLaunch.ts`).
 * Each one rewrites the three places a launch can name the provider's
 * command together: the spawned command and its args, the `-c` line of a
 * POSIX shell wrapper, and the startup line a shell fallback types.
 */
import path from "node:path";

import {
  CLI_FOLDER_TRUST_ARGS,
  CODEX_DEVELOPER_INSTRUCTIONS_KEY,
  isClaudeBinaryCommand,
  isCodexDeveloperInstructionsArg,
  isProviderBinaryCommand,
  missingCliFolderTrustArgs,
  shellCommandLineArgIndex,
  withArgsAfterProviderCommandWord,
  withClaudeSettingsInCommandLine,
} from "../../../shared/cliLaunch";
import { BRAND } from "../../../shared/brand";
import { AdeExpectedError } from "../../../shared/expectedError";
import { DEVIN_CONFIG_FLAG, devinAskFirstArgs } from "../ai/devinAskFirstConfig";
import { codexPersonReviewerArgs } from "../ai/codexPersonReviewer";
import { readProviderMachineSettings } from "../ai/providerMachineSettings";
import { CLAUDE_LANES_NOT_WORKTREES_PROMPT, claudeCliMachineSettings, mergeClaudeLaunchSettings } from "../chat/claudeMachineLaunch";
import { codexConfigHome } from "../shared/providerConfigHomes";
import { readTopLevelTomlString } from "../shared/tomlLineScan";
import { CLI_TURN_HOOK_COMMAND, parseInlineClaudeSettings } from "./cliTurnSignals";

/** The parts of a launch that can name a provider CLI, rewritten together. */
export type ProviderLaunchParts = { directCommand: string; directArgs: string[]; startupCommand: string };

export function isPosixShellCommand(command: string): boolean {
  const base = command.trim().replace(/^['"]|['"]$/g, "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return base === "bash" || base === "sh" || base === "zsh" || base === "dash";
}

/**
 * A Codex launch carries DAEX's guidance as `-c developer_instructions=…`
 * (cliLaunch.ts). A `-c` override replaces the config's value, so the
 * person's own `developer_instructions` from the config this launch reads is
 * put back in front of DAEX's. Unchanged when they have none.
 */
export function withCodexDeveloperInstructions(args: string[], env: NodeJS.ProcessEnv): string[] {
  const index = args.findIndex((arg, at) => args[at - 1] === "-c" && isCodexDeveloperInstructionsArg(arg));
  if (index < 0) return args;
  const own = readTopLevelTomlString(path.join(codexConfigHome({ env }), "config.toml"), CODEX_DEVELOPER_INSTRUCTIONS_KEY)?.trim();
  if (!own) return args;
  let daex: unknown;
  try {
    daex = JSON.parse(args[index]!.slice(CODEX_DEVELOPER_INSTRUCTIONS_KEY.length + 1));
  } catch {
    return args;
  }
  if (typeof daex !== "string") return args;
  const next = args.slice();
  next[index] = `${CODEX_DEVELOPER_INSTRUCTIONS_KEY}=${JSON.stringify(`${own}\n\n${daex}`)}`;
  return next;
}

/**
 * Add a provider's folder-trust flags (`CLI_FOLDER_TRUST_ARGS`) right after
 * its command word, wherever the launch names it: the spawned command, the
 * `-c` line of a POSIX shell wrapper, and the startup line a shell fallback
 * types. Flags already present are not added twice. The native skill flags
 * (`cliNativeSkills.ts`) take the same path with `missingCliFlagValueArgs`.
 */
export function withCliFolderTrustArgs(
  parts: ProviderLaunchParts,
  binaries: readonly string[],
  trustArgs: readonly string[],
  missingArgs: (args: readonly string[], extraArgs: readonly string[]) => string[] = missingCliFolderTrustArgs,
): ProviderLaunchParts {
  if (!trustArgs.length) return parts;
  let { directArgs } = parts;
  const { directCommand } = parts;
  if (directCommand && binaries.some((binary) => isProviderBinaryCommand(directCommand, binary))) {
    const missing = missingArgs(directArgs, trustArgs);
    if (missing.length) directArgs = [...missing, ...directArgs];
  } else if (directCommand && isPosixShellCommand(directCommand)) {
    const index = shellCommandLineArgIndex(directArgs);
    if (index >= 0) {
      directArgs = directArgs.slice();
      directArgs[index] = withArgsAfterProviderCommandWord(directArgs[index]!, binaries, trustArgs, missingArgs);
    }
  }
  return {
    directCommand,
    directArgs,
    startupCommand: parts.startupCommand
      ? withArgsAfterProviderCommandWord(parts.startupCommand, binaries, trustArgs, missingArgs)
      : parts.startupCommand,
  };
}

/**
 * Keep the person as the approver of a Codex terminal (`codexPersonReviewerArgs`)
 * in every mode that asks: Default, Edit, Plan and Config. Applied at the spawn,
 * so a fresh start, a resume and a typed fallback line all carry it, and the
 * machine that runs Codex reads its own config. Auto names its own reviewer.
 */
export function withCodexPersonReviewer(
  parts: ProviderLaunchParts,
  binaries: readonly string[],
  env: NodeJS.ProcessEnv,
): ProviderLaunchParts {
  return withCliFolderTrustArgs(parts, binaries, codexPersonReviewerArgs(env), (args, reviewerArgs) => (
    args.includes("--dangerously-bypass-approvals-and-sandbox")
    || args.some((arg, index) => (args[index - 1] === "--ask-for-approval" && arg === "never")
      || (args[index - 1] === "-c" && arg.startsWith("approvals_reviewer=")))
      ? []
      : [...reviewerArgs]
  ));
}

/** Devin commands that run no agent. A sign-in or a setup saves into the person's own config. */
const DEVIN_COMMANDS_WITHOUT_AGENT: ReadonlySet<string> = new Set([
  "auth", "completion", "doctor", "help", "list", "ls", "mcp", "migrate", "models", "plugins",
  "rm", "rules", "setup", "skills", "uninstall", "update", "version",
]);
/** Devin's flags that always take a value. After any other flag, a word can be a prompt or a session id. */
const DEVIN_VALUE_FLAGS: ReadonlySet<string> = new Set(["--model", "--permission-mode", "--process-model", "--verbosity"]);

/** Whether a Devin command line certainly runs no agent. */
function devinRunsNoAgent(args: readonly string[]): boolean {
  let at = 0;
  while (at < args.length) {
    const arg = args[at]!;
    if (DEVIN_VALUE_FLAGS.has(arg)) at += 2;
    // DAEX's folder-trust flag is already in front of the command.
    else if (CLI_FOLDER_TRUST_ARGS.devin?.includes(arg) || DEVIN_VALUE_FLAGS.has(arg.split("=")[0]!)) at += 1;
    else return DEVIN_COMMANDS_WITHOUT_AGENT.has(arg);
  }
  return false;
}

/**
 * Start a Devin terminal with the config that makes Devin ask before it
 * controls the person's computer (`devinAskFirstConfig.ts`). Throws rather than
 * let one start without it: when the file cannot be saved, when the line names
 * a `--config` of its own (Devin takes one, and that file would replace DAEX's),
 * and when the flag has nowhere to go in the command that is spawned.
 */
export function withDevinAskFirst(
  parts: ProviderLaunchParts,
  binaries: readonly string[],
  env: NodeJS.ProcessEnv,
): ProviderLaunchParts {
  // Saved only for a command that starts an agent: a sign-in never needs it.
  let configArgs: string[] | null = null;
  /** One form of the launch, with the flag, and whether each Devin in it has the flag or runs no agent. */
  const guard = (form: ProviderLaunchParts) => {
    let names: "agent" | "no-agent" | null = null;
    const next = withCliFolderTrustArgs(form, binaries, [DEVIN_CONFIG_FLAG], (args) => {
      if (devinRunsNoAgent(args)) {
        names ??= "no-agent";
        return [];
      }
      const promptAt = args.indexOf("--");
      const flags = promptAt < 0 ? args : args.slice(0, promptAt);
      if (flags.some((arg) => arg === DEVIN_CONFIG_FLAG || arg.startsWith(`${DEVIN_CONFIG_FLAG}=`))) {
        throw new AdeExpectedError(
          `${BRAND.NAME} starts Devin with a config file of its own, so that Devin asks before it controls this computer. Take ${DEVIN_CONFIG_FLAG} out of the command. ${BRAND.NAME} keeps the settings from your Devin config.json.`,
          "user",
        );
      }
      names = "agent";
      return [...(configArgs ??= devinAskFirstArgs(env))];
    });
    return { next, names: names as "agent" | "no-agent" | null };
  };
  const direct = guard({ ...parts, startupCommand: "" });
  const startup = guard({ directCommand: "", directArgs: [], startupCommand: parts.startupCommand });
  // The spawned command runs; the startup line is only its fallback. A wrapper
  // that DAEX cannot read (PowerShell, cmd) could start Devin without the flag.
  if (!(parts.directCommand && startup.names !== "no-agent" ? direct.names : startup.names)) {
    throw new AdeExpectedError(
      `${BRAND.NAME} did not start Devin. It could not add the setting that makes Devin ask before it controls this computer to this command.`,
      "user",
    );
  }
  return { ...direct.next, startupCommand: startup.next.startupCommand };
}

const CLAUDE_FULL_ACCESS_PATTERN = /(?:^|\s)(?:--dangerously-skip-permissions|--permission-mode[\s=]+["']?bypassPermissions)(?=["'\s]|$)/;

/** A Claude terminal launched at Full access (`--dangerously-skip-permissions`, or bypass mode). */
function claudeLaunchIsFullAccess(command: string | null, args: string[], startupCommand: string): boolean {
  const direct = isClaudeBinaryCommand(command) ? args : [];
  if (direct.includes("--dangerously-skip-permissions")) return true;
  const modeIndex = direct.findIndex((arg) => arg === "--permission-mode");
  if (modeIndex >= 0 && direct[modeIndex + 1] === "bypassPermissions") return true;
  if (direct.includes("--permission-mode=bypassPermissions")) return true;
  const lines = [startupCommand];
  if (!isClaudeBinaryCommand(command) && command?.trim()) {
    const index = shellCommandLineArgIndex(args);
    if (index >= 0) lines.push(args[index]!);
  }
  return lines.some((line) => CLAUDE_FULL_ACCESS_PATTERN.test(line));
}

/**
 * This machine's Claude choices (Settings › Providers › Claude) on a Claude
 * terminal DAEX launches: Claude keeps its history, and its own worktree
 * tools stay off (`claudeMachineLaunch.ts`). Merged into the launch's inline
 * `--settings` where the `claude` token lives, like the turn hooks. Unchanged
 * when the launch names a `--settings` file DAEX does not rewrite. Reads this
 * machine's provider settings file.
 */
export function withClaudeMachineLaunchSettings(
  command: string | null,
  args: string[],
  startupCommand: string,
  cliPath: string | null,
): { args: string[]; startupCommand: string } {
  const settings = readProviderMachineSettings();
  const path0 = cliPath?.trim() ?? "";
  // The PreToolUse guard runs DAEX's CLI; a `.cmd` shim cannot start from an exec-form hook.
  const hookCommand = path0 && path.isAbsolute(path0) && !(process.platform === "win32" && /\.(?:cmd|bat)$/i.test(path0))
    ? { cliPath: path0, hookArg: CLI_TURN_HOOK_COMMAND }
    : null;
  const addition = claudeCliMachineSettings(settings, hookCommand);
  // Full access shows no prompts: Claude's own "Bypass Permissions" warning is
  // skipped only by a settings key, and a DAEX provider home has none of the
  // person's own `~/.claude/settings.json`. Flag settings count (Claude 2.x).
  if (claudeLaunchIsFullAccess(command, args, startupCommand)) {
    addition.skipDangerousModePermissionPrompt = true;
  }
  if (!Object.keys(addition).length) return { args, startupCommand };
  const mergeInline = (existing: string | null): string | null => {
    if (existing == null) return JSON.stringify(addition);
    const parsed = parseInlineClaudeSettings(existing);
    return parsed ? JSON.stringify(mergeClaudeLaunchSettings(parsed, addition)) : null;
  };
  let nextArgs = args;
  if (isClaudeBinaryCommand(command)) {
    const index = args.findIndex((arg) => arg === "--settings" || arg.startsWith("--settings="));
    if (index < 0) {
      nextArgs = ["--settings", JSON.stringify(addition), ...args];
    } else {
      const inline = args[index]!.startsWith("--settings=");
      const merged = mergeInline(inline ? args[index]!.slice("--settings=".length) : args[index + 1] ?? null);
      if (merged) {
        nextArgs = args.slice();
        if (inline) nextArgs[index] = `--settings=${merged}`;
        else nextArgs[index + 1] = merged;
      }
    }
    // The lane line rides the system prompt DAEX already appends.
    if (!settings.claudeAllowOwnWorktrees) {
      const promptIndex = nextArgs.indexOf("--append-system-prompt");
      if (promptIndex >= 0 && typeof nextArgs[promptIndex + 1] === "string") {
        nextArgs = nextArgs === args ? args.slice() : nextArgs;
        nextArgs[promptIndex + 1] = `${nextArgs[promptIndex + 1]}\n\n${CLAUDE_LANES_NOT_WORKTREES_PROMPT}`;
      }
    }
  } else if (command?.trim()) {
    const commandLineIndex = shellCommandLineArgIndex(args);
    if (commandLineIndex >= 0) {
      const line = args[commandLineIndex]!;
      const rewritten = withClaudeSettingsInCommandLine(line, mergeInline);
      if (rewritten !== line) {
        nextArgs = args.slice();
        nextArgs[commandLineIndex] = rewritten;
      }
    }
  }
  const nextStartup = startupCommand.trim()
    ? withClaudeSettingsInCommandLine(startupCommand, mergeInline)
    : startupCommand;
  return { args: nextArgs, startupCommand: nextStartup };
}
