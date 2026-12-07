import path from "node:path";

import type { LaneSetupScriptConfig, LaneSetupStep, LaneSetupStepPhase } from "../../../shared/types";
import { laneSetupScriptHasWork } from "../../../shared/types";
import { macosOnlyToolOnLinux } from "../../../shared/laneSetupPlatform";

/** One structured setup step as it runs on this platform. */
export type ResolvedSetupStep = {
  /** `setup:<id>`; unique within the run. */
  id: string;
  label: string;
  commands: string[];
  phase: LaneSetupStepPhase;
  group?: string;
  timeoutMs?: number;
};

export type ResolvedSetupScript = {
  /** The flat command list (empty when structured `steps` replace it). */
  commands: string[];
  /** Structured steps for this platform, when the config declares any. */
  steps?: ResolvedSetupStep[];
  scriptPath?: string;
  injectPrimaryPath: boolean;
  /**
   * Set on Linux when the commands that run were written for macOS (shared
   * macOS/Linux commands that call macOS-only tools, with no Linux commands):
   * they still run, and the setup step says how to fix the template.
   */
  macosOnlyOnLinux?: string;
};

/**
 * Pick the platform-appropriate setup commands / script path out of a setup
 * script config. Returns null when nothing is configured for this platform, so
 * callers can skip the step entirely instead of emitting an empty one.
 *
 * A leaf module rather than part of `laneTemplateService`: the executor
 * (`laneEnvironmentService`) must resolve exactly the way the template UI
 * promises, and it has no business importing template CRUD to do so.
 */
export function resolveSetupScriptConfig(
  cfg: LaneSetupScriptConfig | undefined,
  platform: NodeJS.Platform = process.platform,
): ResolvedSetupScript | null {
  if (!laneSetupScriptHasWork(cfg)) return null;

  const isWindows = platform === "win32";
  const isMac = platform === "darwin";
  const isLinux = platform === "linux";

  const structured = Array.isArray(cfg.steps) && cfg.steps.length > 0;
  const steps = structured ? resolveSetupSteps(cfg.steps!, platform) : undefined;
  // Structured steps replace the flat lists; a script path still runs after them.
  const commands = structured ? [] : platformCommandList(cfg, platform);

  const scriptPath = (isWindows
    ? (cfg.windowsScriptPath ?? cfg.scriptPath)
    : ((isMac ? cfg.macosScriptPath : isLinux ? cfg.linuxScriptPath : undefined) ?? cfg.unixScriptPath ?? cfg.scriptPath)
  )?.trim();

  if (commands.length === 0 && !scriptPath && !steps?.length) return null;

  const macosTool = isLinux ? macosOnlyToolOnLinux(cfg) : null;

  return {
    commands,
    ...(steps?.length ? { steps } : {}),
    ...(scriptPath ? { scriptPath } : {}),
    injectPrimaryPath: cfg.injectPrimaryPath ?? false,
    ...(macosTool ? { macosOnlyOnLinux: macosTool } : {}),
  };
}

type CommandLists = Pick<LaneSetupStep, "commands" | "unixCommands" | "macosCommands" | "linuxCommands" | "windowsCommands">;

/** The most specific list wins: this OS's own, then macOS/Linux, then any OS. Trimmed, blanks dropped. */
function platformCommandList(lists: CommandLists, platform: NodeJS.Platform): string[] {
  const own = platform === "win32"
    ? lists.windowsCommands
    : (platform === "darwin" ? lists.macosCommands : platform === "linux" ? lists.linuxCommands : undefined) ?? lists.unixCommands;
  return (own ?? lists.commands ?? [])
    .map((command) => command.trim())
    .filter((command) => command.length > 0);
}

function stepLabel(step: LaneSetupStep, commands: string[]): string {
  const label = step.label?.trim();
  if (label) return label;
  const first = commands[0]!.replace(/\s+/g, " ");
  const short = first.length > 80 ? `${first.slice(0, 79)}…` : first;
  return commands.length > 1 ? `${short} (+${commands.length - 1})` : short;
}

/**
 * A template's structured steps as they run here: steps with nothing to run on
 * this platform drop out, the rest keep their declared order, phase and group.
 */
export function resolveSetupSteps(
  steps: readonly LaneSetupStep[],
  platform: NodeJS.Platform = process.platform,
): ResolvedSetupStep[] {
  const seen = new Set<string>();
  const resolved: ResolvedSetupStep[] = [];
  steps.forEach((step, index) => {
    if (!step || typeof step !== "object") return;
    const commands = platformCommandList(step, platform);
    if (commands.length === 0) return;
    let id = `setup:${step.id?.trim() || String(index + 1)}`;
    if (seen.has(id)) id = `${id}-${index + 1}`;
    seen.add(id);
    const group = step.group?.trim();
    resolved.push({
      id,
      label: stepLabel(step, commands),
      commands,
      phase: step.phase === "background" ? "background" : "blocking",
      ...(group ? { group } : {}),
      ...(typeof step.timeoutMs === "number" && step.timeoutMs > 0 ? { timeoutMs: step.timeoutMs } : {}),
    });
  });
  return resolved;
}

/** Extensions Windows can actually launch a script file with. */
const WINDOWS_RUNNABLE_SCRIPT_EXTENSIONS = new Set([".ps1", ".cmd", ".bat", ".exe", ".com"]);

/**
 * Reject a script file Windows cannot execute, with a message that says what to
 * do about it.
 *
 * On win32 a `scripts/setup.sh` (or an extension-less script) is not runnable:
 * there is no shebang handling, and `shouldUseWindowsCmdWrapper` hands an
 * extension-less path to `cmd.exe`, which fails with a raw `ENOEXEC` /
 * "not recognized" that reads as an ADE bug rather than a config mistake. The
 * fix the user needs is `windowsScriptPath` (or `windowsCommands`), so name it.
 *
 * Returns null when the path is fine — or on any non-Windows platform, where
 * the executable bit and shebang decide.
 */
export function unsupportedWindowsScriptPathError(
  scriptPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32") return null;
  const ext = path.win32.extname(scriptPath).toLowerCase();
  if (WINDOWS_RUNNABLE_SCRIPT_EXTENSIONS.has(ext)) return null;
  return `Windows cannot run the setup script "${scriptPath}"${
    ext ? ` (${ext} files are not executable on Windows)` : " (no runnable file extension)"
  }. Set a Windows setup script (windowsScriptPath) or Windows commands for this template.`;
}
