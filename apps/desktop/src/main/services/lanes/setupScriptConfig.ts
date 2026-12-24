import path from "node:path";

import type { LaneSetupScriptConfig, LaneSetupStep, LaneSetupStepPhase } from "../../../shared/types";
import { laneSetupScriptHasWork } from "../../../shared/types";
import { macosOnlyToolOnLinux } from "../../../shared/laneSetupPlatform";
import { CANT_READ, hasSetupCommands } from "../../../shared/readableLaneTemplate";

/** One setup step as it runs on this platform. */
export type ResolvedSetupStep = {
  /** `setup-script` for the flat lists, `setup:<id>` for a declared step; unique within the run. */
  id: string;
  label: string;
  commands: string[];
  phase: LaneSetupStepPhase;
  group?: string;
  timeoutMs?: number;
  /** The configured script file runs after this step's commands. */
  runsScriptFile?: boolean;
};

export type ResolvedSetupScript = {
  /**
   * The steps to run, in order. Flat command lists are one blocking step
   * (`setup-script`, the label it always had) that also runs the script file;
   * declared `steps` replace them, with the script file as a last blocking step.
   */
  steps: ResolvedSetupStep[];
  scriptPath?: string;
  injectPrimaryPath: boolean;
  /**
   * Set on Linux when the commands that run were written for macOS (shared
   * macOS/Linux commands that call macOS-only tools, with no Linux commands):
   * they still run, and the setup step says how to fix the template.
   */
  macosOnlyOnLinux?: string;
  /** Parts for this platform that can't be read (`readableLaneTemplate`): left out of `steps`. */
  unreadable: string[];
};

const MACOS_ON_LINUX_NOTE = "written for macOS: add Linux commands to the template";

/**
 * Pick the platform-appropriate setup steps / script path out of a setup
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
  // A part that can't be read is no work.
  if (!laneSetupScriptHasWork(cfg && JSON.parse(JSON.stringify(cfg), (_key, value: unknown) => (value === CANT_READ ? null : value)))) return null;
  cfg = cfg!;
  const unreadable = new Set<string>();
  if (cfg.steps && !cfg.steps.some(hasSetupCommands)) {
    // No step with commands: the flat ones run, and steps that broke the setup before are named.
    const inSteps = new Set<string>();
    resolveSetupSteps(cfg.steps, platform, inSteps);
    if (inSteps.size) unreadable.add("setupScript.steps");
    cfg = { ...cfg, steps: undefined };
  }

  const isWindows = platform === "win32";
  const isMac = platform === "darwin";
  const isLinux = platform === "linux";

  // The most specific one that is set and can be read.
  const scriptPaths = (isWindows
    ? [cfg.windowsScriptPath, cfg.scriptPath]
    : [isMac ? cfg.macosScriptPath : isLinux ? cfg.linuxScriptPath : undefined, cfg.unixScriptPath, cfg.scriptPath]
  ).filter((file) => file != null);
  if (scriptPaths[0] === CANT_READ) unreadable.add("the setup script file");
  const scriptPath = scriptPaths.find((file) => file !== CANT_READ)?.trim() || undefined;
  const macosTool = isLinux ? macosOnlyToolOnLinux(cfg) : null;

  const steps: ResolvedSetupStep[] = [];
  if (Array.isArray(cfg.steps) && cfg.steps.length > 0) {
    steps.push(...resolveSetupSteps(cfg.steps, platform, unreadable));
    if (scriptPath) {
      steps.push({
        // Not a declared step's id (`script`, `script-file`, …).
        id: uniqueStepId("setup:script", steps),
        label: macosTool ? `Run setup script file (${MACOS_ON_LINUX_NOTE})` : "Run setup script file",
        commands: [],
        phase: "blocking",
        runsScriptFile: true,
      });
    }
  } else {
    const commands = platformCommandList(cfg, platform, unreadable);
    if (commands.length > 0 || scriptPath) {
      const count = commands.length + (scriptPath ? 1 : 0);
      steps.push({
        id: "setup-script",
        label: `Run setup script (${count} command(s)${macosTool ? `, ${MACOS_ON_LINUX_NOTE}` : ""})`,
        commands,
        phase: "blocking",
        runsScriptFile: Boolean(scriptPath),
      });
    }
  }
  if (steps.length === 0 && unreadable.size === 0) return null;

  return {
    steps,
    unreadable: [...unreadable],
    ...(scriptPath ? { scriptPath } : {}),
    injectPrimaryPath: cfg.injectPrimaryPath ?? false,
    ...(macosTool ? { macosOnlyOnLinux: macosTool } : {}),
  };
}

function uniqueStepId(base: string, steps: readonly ResolvedSetupStep[]): string {
  let id = base;
  for (let suffix = 2; steps.some((step) => step.id === id); suffix += 1) id = `${base}-${suffix}`;
  return id;
}

type CommandLists = Pick<LaneSetupStep, "commands" | "unixCommands" | "macosCommands" | "linuxCommands" | "windowsCommands">;

/**
 * The most specific list wins: this OS's own, then macOS/Linux, then any OS. Trimmed, blanks dropped.
 * An empty list means "nothing here"; one where nothing can be read counts as not there.
 */
function platformCommandList(lists: CommandLists, platform: NodeJS.Platform, unreadable: Set<string>): string[] {
  const candidates = platform === "win32"
    ? [lists.windowsCommands]
    : [platform === "darwin" ? lists.macosCommands : platform === "linux" ? lists.linuxCommands : undefined, lists.unixCommands];
  for (const list of [...candidates, lists.commands]) {
    if (!list) continue;
    const kept = list.filter((command) => command !== CANT_READ);
    if (kept.length < list.length) unreadable.add(`setupScript.${Object.entries(lists).find(([, value]) => value === list)![0]}`);
    if (kept.length || !list.length) return kept.map((command) => command.trim()).filter((command) => command.length > 0);
  }
  return [];
}

function stepLabel(step: LaneSetupStep, commands: string[]): string {
  const label = step.label?.trim();
  if (label) return label;
  const first = commands[0]!.replace(/\s+/g, " ");
  const short = first.length > 80 ? `${first.slice(0, 79)}…` : first;
  return commands.length > 1 ? `${short} (+${commands.length - 1})` : short;
}

/** The longest a Node timer waits: above it, it fires at once and would kill every command. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A template's structured steps as they run here: steps with nothing to run on
 * this platform drop out, the rest keep their declared order, phase and group.
 */
function resolveSetupSteps(steps: readonly LaneSetupStep[], platform: NodeJS.Platform, unreadable: Set<string>): ResolvedSetupStep[] {
  const resolved: ResolvedSetupStep[] = [];
  steps.forEach((step, index) => {
    if (!step || typeof step !== "object") return;
    const commands = platformCommandList(step, platform, unreadable);
    if (commands.length === 0) return;
    const group = step.group === CANT_READ ? undefined : step.group?.trim();
    resolved.push({
      id: uniqueStepId(`setup:${step.id?.trim() || String(index + 1)}`, resolved),
      label: stepLabel(step, commands),
      commands,
      phase: step.phase === "background" ? "background" : "blocking",
      ...(group ? { group } : {}),
      ...(typeof step.timeoutMs === "number" && step.timeoutMs > 0 ? { timeoutMs: Math.min(step.timeoutMs, MAX_TIMER_MS) } : {}),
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
