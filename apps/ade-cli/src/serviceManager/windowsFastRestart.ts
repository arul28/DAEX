import { markBrainStoppedBy } from "../sentry/brainStartsFile";
import { clearBrainStopIntent, noteBrainStopIntent } from "../../../desktop/src/main/services/runtime/liveTurnProjects";
import {
  resolveMachineAdeLayout,
  resolveReachableMachineRuntimeSocketPath,
} from "../services/projects/machineLayout";
import {
  isPidAlive,
  isStaleChannelServeCommandLine,
  killVerifiedWindowsProcess,
  readWindowsProcessFacts,
  resolveAdeServeCliScriptPath,
  resolveAdeServeCommand,
  resolveRuntimeServiceName,
  runtimeServiceMutationsDisabled,
  type AdeServiceCommand,
  type ServiceManagerSpawnSync,
  type WindowsPowerShell,
  type WindowsProcessFacts,
} from "./common";
import {
  isLauncherSupervisor,
  readLauncherBrainCommand,
  readWindowsServicePidRecord,
  resolveWindowsServiceLauncherPath,
  windowsPowerShellRunner,
  type WindowsServicePidRecord,
} from "./installWindows";
import { probeAdeRuntimeInfo, requestAdeRuntimeShutdown } from "./runtimeShutdownRequest";

export type WindowsFastRestartDeps = {
  env?: NodeJS.ProcessEnv;
  serviceName?: string;
  launcherPath?: string;
  pidPath?: string;
  socketPath?: string;
  currentPid?: number;
  readPidRecord?: (pidPath: string) => WindowsServicePidRecord | null;
  isPidAlive?: (pid: number) => boolean;
  /** Optional custom supervisor verifier for unit tests; defaults to PowerShell process-facts + launcher-path verification. */
  verifySupervisor?: (supervisorPid: number, launcherPath: string, env: NodeJS.ProcessEnv) => Promise<boolean>;
  /** Optional custom process-facts reader for unit tests; defaults to async `readWindowsProcessFacts`. */
  readProcessFacts?: (pid: number) => ReturnType<typeof readWindowsProcessFacts>;
  /** Optional custom verified-kill runner for unit tests; defaults to async `killVerifiedWindowsProcess`. */
  killVerifiedProcess?: (
    facts: Pick<WindowsProcessFacts, "pid" | "startTime" | "commandLine">,
  ) => ReturnType<typeof killVerifiedWindowsProcess>;
  /** Legacy synchronous PowerShell override for tests; production always runs async `execFile`. */
  spawnSync?: ServiceManagerSpawnSync;
  requestShutdown?: typeof requestAdeRuntimeShutdown;
  probeRuntimeInfo?: typeof probeAdeRuntimeInfo;
  noteStopIntent?: () => void;
  clearStopIntent?: () => void;
  markStoppedBy?: (pid: number, runtimeDir: string) => void;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  stopWaitMs?: number;
  forceWaitMs?: number;
  bootWaitMs?: number;
  pollIntervalMs?: number;
};

export type WindowsFastRestartResult = {
  ok: boolean;
  domain: string | null;
  error: string | null;
  newPid?: number | null;
  buildHash?: string | null;
};

function isChannelBrainCommandLine(
  commandLine: string,
  launcherPath: string,
  socketPath: string,
): boolean {
  const candidates = [
    readLauncherBrainCommand(launcherPath),
    resolveAdeServeCommand(),
  ].filter((command): command is AdeServiceCommand => command !== null);
  return candidates.some((command) =>
    isStaleChannelServeCommandLine(commandLine, {
      cliScriptPath: resolveAdeServeCliScriptPath(command),
      primarySocketPath: socketPath,
      ignoreCase: true,
    }));
}

async function restartWindowsBrainSelfAsync(args: {
  currentPid: number;
  supervisorPid: number;
  socketPath: string;
  runtimeDir: string;
  noteStopIntent?: () => void;
  clearStopIntent?: () => void;
  requestShutdown: typeof requestAdeRuntimeShutdown;
}): Promise<WindowsFastRestartResult> {
  if (args.supervisorPid === args.currentPid) {
    return { ok: false, domain: "windows-supervisor", error: "windows_supervisor_not_running" };
  }
  try {
    if (args.noteStopIntent) {
      args.noteStopIntent();
    } else {
      noteBrainStopIntent("accepted_update", {
        runtimeDir: args.runtimeDir,
        socketPath: args.socketPath,
      });
    }
  } catch {
    // Best-effort stop intent marker.
  }
  const shutdown = await args.requestShutdown({ pid: args.currentPid, socketPath: args.socketPath, timeoutMs: 2_000 });
  if (!shutdown.requested) {
    try {
      if (args.clearStopIntent) {
        args.clearStopIntent();
      } else {
        clearBrainStopIntent({ runtimeDir: args.runtimeDir, socketPath: args.socketPath });
      }
    } catch {
      // Best-effort stop intent cleanup after failed self-shutdown.
    }
    return {
      ok: false,
      domain: "windows-supervisor",
      error: `windows_brain_self_shutdown_failed: ${shutdown.reason}`,
    };
  }
  return { ok: true, domain: "windows-supervisor", error: null };
}

async function restartWindowsBrainExternalAsync(args: {
  record: WindowsServicePidRecord;
  pidPath: string;
  readRecord: (pidPath: string) => WindowsServicePidRecord | null;
  launcherPath: string;
  socketPath: string;
  runtimeDir: string;
  alive: (pid: number) => boolean;
  requestShutdown: typeof requestAdeRuntimeShutdown;
  probeInfo: typeof probeAdeRuntimeInfo;
  readProcessFacts: (pid: number) => ReturnType<typeof readWindowsProcessFacts>;
  killVerifiedProcess: (
    facts: Pick<WindowsProcessFacts, "pid" | "startTime" | "commandLine">,
  ) => ReturnType<typeof killVerifiedWindowsProcess>;
  markStoppedBy: (pid: number, runtimeDir: string) => void;
  sleep: (ms: number) => Promise<void>;
  nowMs: () => number;
  pollMs: number;
  stopWaitMs: number;
  forceWaitMs: number;
  bootWaitMs: number;
}): Promise<WindowsFastRestartResult> {
  const previousBrainPid = args.record.runtimePid;
  const waitUntilExited = async (pid: number, budgetMs: number): Promise<boolean> => {
    const deadline = args.nowMs() + budgetMs;
    while (args.alive(pid)) {
      if (args.nowMs() >= deadline) return false;
      await args.sleep(Math.min(args.pollMs, Math.max(1, deadline - args.nowMs())));
    }
    return true;
  };

  if (previousBrainPid != null && previousBrainPid > 0 && args.alive(previousBrainPid)) {
    const shutdown = await args.requestShutdown({ pid: previousBrainPid, socketPath: args.socketPath, timeoutMs: 2_000 });
    let exited = shutdown.requested ? await waitUntilExited(previousBrainPid, args.stopWaitMs) : false;
    if (!exited && args.alive(previousBrainPid)) {
      // Escalate to verified kill of ONLY the Brain child process (leaving the
      // Windows supervisor alive so it immediately respawns the new layer).
      const facts = await args.readProcessFacts(previousBrainPid);
      if (facts.state === "gone") {
        exited = true;
      } else if (facts.state === "unreadable") {
        return {
          ok: false,
          domain: "windows-supervisor",
          error: `windows_brain_stop_unverified: ${facts.reason}`,
        };
      } else if (
        facts.facts.parentPid === args.record.supervisorPid
        && isChannelBrainCommandLine(facts.facts.commandLine, args.launcherPath, args.socketPath)
      ) {
        const outcome = await args.killVerifiedProcess(facts.facts);
        if (outcome === "killed" || outcome === "stopped") {
          try {
            args.markStoppedBy(previousBrainPid, args.runtimeDir);
          } catch {
            // Best-effort crash-loop marker; do not abort a completed stop.
          }
          exited = await waitUntilExited(previousBrainPid, args.forceWaitMs);
        }
      }
    }
    if (!exited && args.alive(previousBrainPid)) {
      return { ok: false, domain: "windows-supervisor", error: "windows_brain_stop_failed" };
    }
  }

  // Wait for the Windows supervisor to start the replacement Brain and answer
  // `runtime/info` with a fresh PID. If the supervisor recorded a future
  // `nextRestartAt` backoff delay, extend the deadline by that bounded delay
  // (up to 30 s extra) so planned restarts do not time out prematurely.
  const MAX_SCHEDULED_RESTART_EXTENSION_MS = 30_000;
  let bootDeadline = args.nowMs() + args.bootWaitMs;
  let extendedForScheduledRestart = false;
  const maybeExtendForScheduledRestart = (): void => {
    if (extendedForScheduledRestart) return;
    const latest = args.readRecord(args.pidPath);
    if (!latest?.nextRestartAt) return;
    const scheduledMs = Date.parse(latest.nextRestartAt);
    if (!Number.isFinite(scheduledMs)) return;
    const delayMs = scheduledMs - args.nowMs();
    if (delayMs > 0) {
      extendedForScheduledRestart = true;
      bootDeadline = Math.max(
        bootDeadline,
        args.nowMs() + Math.min(delayMs, MAX_SCHEDULED_RESTART_EXTENSION_MS) + args.bootWaitMs,
      );
    }
  };
  maybeExtendForScheduledRestart();

  let lastProbeReason = "timeout";
  for (;;) {
    maybeExtendForScheduledRestart();
    const remainingMs = bootDeadline - args.nowMs();
    if (remainingMs <= 0) {
      return {
        ok: false,
        domain: "windows-supervisor",
        error: `windows_brain_restart_timeout: ${lastProbeReason}`,
      };
    }
    const probe = await args.probeInfo({
      socketPath: args.socketPath,
      timeoutMs: Math.min(1_500, remainingMs),
    });
    if (probe.ok && probe.pid !== previousBrainPid) {
      return {
        ok: true,
        domain: "windows-supervisor",
        error: null,
        newPid: probe.pid,
        buildHash: probe.buildHash,
      };
    }
    if (!probe.ok) lastProbeReason = probe.reason;
    if (args.nowMs() >= bootDeadline) {
      return {
        ok: false,
        domain: "windows-supervisor",
        error: `windows_brain_restart_timeout: ${lastProbeReason}`,
      };
    }
    if (!args.alive(args.record.supervisorPid)) {
      return { ok: false, domain: "windows-supervisor", error: "windows_supervisor_exited" };
    }
    await args.sleep(Math.min(args.pollMs, Math.max(1, bootDeadline - args.nowMs())));
  }
}

/**
 * Windows equivalent of macOS `launchctl kickstart -k`: cleanly swaps the
 * supervised Windows Brain process onto a newly activated fast layer without
 * tearing down or reinstalling the Windows supervisor/startup task.
 *
 * Always proves `supervisorPid` is this launcher's PowerShell supervisor before
 * stopping the Brain (preventing PID-reuse / `EPERM` hazards), and uses
 * non-blocking async PowerShell (`execFile` with `windowsHide: true`) so
 * Electron's main thread never stalls on escalation.
 */
export async function restartWindowsBrainServiceImmediateAsync(
  deps: WindowsFastRestartDeps = {},
): Promise<WindowsFastRestartResult> {
  if (
    !deps.spawnSync
    && !deps.requestShutdown
    && !deps.probeRuntimeInfo
    && !deps.readPidRecord
    && !deps.verifySupervisor
    && runtimeServiceMutationsDisabled()
  ) {
    return { ok: false, domain: null, error: "disabled_in_test" };
  }
  const env = deps.env ?? process.env;
  const serviceName = deps.serviceName ?? resolveRuntimeServiceName(env);
  const launcherPath = deps.launcherPath ?? resolveWindowsServiceLauncherPath({ env, serviceName });
  const pidPath = deps.pidPath ?? `${launcherPath}.pid.json`;
  const readRecord = deps.readPidRecord ?? ((target: string) => readWindowsServicePidRecord({ pidPath: target }));
  const alive = deps.isPidAlive ?? isPidAlive;
  const currentPid = deps.currentPid ?? process.pid;
  const machineLayout = resolveMachineAdeLayout(env, "win32");
  const socketPath = deps.socketPath ?? resolveReachableMachineRuntimeSocketPath(env, "win32");
  const requestShutdown = deps.requestShutdown ?? requestAdeRuntimeShutdown;
  const probeInfo = deps.probeRuntimeInfo ?? probeAdeRuntimeInfo;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowMs = deps.nowMs ?? Date.now;
  const pollMs = Math.max(10, Math.floor(deps.pollIntervalMs ?? 100));
  // Allow enough cooperative shutdown time for an in-flight MCP OAuth token
  // renewal (up to 8 s) + SQLite/CRDT flush before escalating to forced kill.
  const stopWaitMs = Math.max(100, Math.floor(deps.stopWaitMs ?? 10_000));
  const forceWaitMs = Math.max(100, Math.floor(deps.forceWaitMs ?? 2_000));
  const bootWaitMs = Math.max(250, Math.floor(deps.bootWaitMs ?? 12_000));

  // Production uses `common.ts`'s non-blocking async PowerShell runner; only tests
  // that explicitly inject `deps.spawnSync` use the synchronous adapter.
  const psRunner: WindowsPowerShell | undefined = deps.spawnSync ? windowsPowerShellRunner(deps.spawnSync) : undefined;
  const readProcessFacts = deps.readProcessFacts ?? ((pid: number) => readWindowsProcessFacts(pid, psRunner));
  const killVerifiedProcess = deps.killVerifiedProcess
    ?? ((facts: Pick<WindowsProcessFacts, "pid" | "startTime" | "commandLine">) => killVerifiedWindowsProcess(facts, psRunner));
  const verifySupervisor = deps.verifySupervisor ?? (async (supervisorPid: number, launcher: string, procEnv: NodeJS.ProcessEnv) => {
    const facts = await readProcessFacts(supervisorPid);
    return facts.state === "found" && isLauncherSupervisor(facts.facts, launcher, procEnv);
  });

  const record = readRecord(pidPath);
  if (!record || !Number.isInteger(record.supervisorPid) || record.supervisorPid <= 0 || !alive(record.supervisorPid)) {
    return { ok: false, domain: "windows-supervisor", error: "windows_supervisor_not_running" };
  }
  const supervisorVerified = await verifySupervisor(record.supervisorPid, launcherPath, env);
  if (!supervisorVerified) {
    return { ok: false, domain: "windows-supervisor", error: "windows_supervisor_not_running" };
  }

  if (record.runtimePid != null && record.runtimePid === currentPid) {
    return await restartWindowsBrainSelfAsync({
      currentPid,
      supervisorPid: record.supervisorPid,
      socketPath,
      runtimeDir: machineLayout.runtimeDir,
      noteStopIntent: deps.noteStopIntent,
      clearStopIntent: deps.clearStopIntent,
      requestShutdown,
    });
  }

  const markStoppedBy = deps.markStoppedBy ?? ((pid: number, runtimeDir: string) => {
    markBrainStoppedBy(pid, "service_reinstall", runtimeDir);
  });

  return await restartWindowsBrainExternalAsync({
    record,
    pidPath,
    readRecord,
    launcherPath,
    socketPath,
    runtimeDir: machineLayout.runtimeDir,
    alive,
    requestShutdown,
    probeInfo,
    readProcessFacts,
    killVerifiedProcess,
    markStoppedBy,
    sleep,
    nowMs,
    pollMs,
    stopWaitMs,
    forceWaitMs,
    bootWaitMs,
  });
}
