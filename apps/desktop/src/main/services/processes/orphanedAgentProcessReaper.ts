import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Logger } from "../logging/logger";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";

const execFileAsync = promisify(execFile);

export type OrphanedAdeAgentProcess = {
  uid?: number;
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
};

function isAdeSpawnedCodexExec(command: string): boolean {
  return ADE_DIR_NAMES.some((name) => command.includes(`/${name}/worktrees/`))
    && (
      /node_modules\/\.bin\/codex\s+exec\b/.test(command)
      || /\/codex(?:\s+|\/codex\s+)exec\b/.test(command)
    );
}

function isLinuxUserSubreaperCommand(command: string): boolean {
  return /(?:^|\/)systemd\s+--user\b/.test(command);
}

export function parseOrphanedAdeAgentProcesses(
  stdout: string,
  options: { currentUid?: number | null; includeUserSubreapers?: boolean } = {},
): OrphanedAdeAgentProcess[] {
  const currentUid = options.currentUid ?? null;
  const includeUserSubreapers = options.includeUserSubreapers ?? (process.platform === "linux");
  type ParsedRow = { uid?: number; pid: number; ppid: number; pgid: number; command: string };
  const rows: ParsedRow[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    // 5-column format: uid pid ppid pgid command (new ps args)
    const match5 = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (match5) {
      const uid = Number.parseInt(match5[1], 10);
      const pid = Number.parseInt(match5[2], 10);
      const ppid = Number.parseInt(match5[3], 10);
      const pgid = Number.parseInt(match5[4], 10);
      const command = match5[5];
      if (!Number.isFinite(uid) || !Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid)) continue;
      rows.push({ uid, pid, ppid, pgid, command });
      continue;
    }
    // 4-column legacy format: pid ppid pgid command
    const match4 = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match4) continue;
    const pid = Number.parseInt(match4[1], 10);
    const ppid = Number.parseInt(match4[2], 10);
    const pgid = Number.parseInt(match4[3], 10);
    const command = match4[4];
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid)) continue;
    rows.push({ pid, ppid, pgid, command });
  }

  const subreaperPids = new Set<number>([1]);
  if (includeUserSubreapers) {
    for (const row of rows) {
      if (currentUid !== null && row.uid !== undefined && row.uid !== currentUid) continue;
      if (isLinuxUserSubreaperCommand(row.command)) {
        subreaperPids.add(row.pid);
      }
    }
  }

  const out: OrphanedAdeAgentProcess[] = [];
  for (const row of rows) {
    if (currentUid !== null && row.uid !== undefined && row.uid !== currentUid) continue;
    if (!subreaperPids.has(row.ppid)) continue;
    if (!isAdeSpawnedCodexExec(row.command)) continue;
    out.push(row);
  }
  return out;
}

export async function recoverOrphanedAdeAgentProcesses(args: {
  logger: Pick<Logger, "warn">;
  processKill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
}): Promise<OrphanedAdeAgentProcess[]> {
  if (process.platform === "win32") return [];
  const processKill = args.processKill ?? ((pid: number, signal?: NodeJS.Signals | 0) =>
    process.kill(pid, signal as NodeJS.Signals | undefined));
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  const psArgs = process.platform === "linux"
    ? ["-eww", "-o", "uid=,pid=,ppid=,pgid=,args="]
    : ["-axww", "-o", "uid=,pid=,ppid=,pgid=,command="];
  try {
    const { stdout } = await execFileAsync("ps", psArgs, { timeout: 2_000 });
    const targets = parseOrphanedAdeAgentProcesses(stdout, { currentUid });
    const killedGroups = new Set<number>();
    for (const proc of targets) {
      // Only signal the whole process group when the orphan is its own process-group
      // leader (`pgid === pid`). Signaling `-pgid` when `pgid !== pid` risks killing
      // a shared live process group (such as DAEX itself or a user's shell session).
      const killGroup = proc.pgid > 1 && proc.pgid === proc.pid;
      const killPid = killGroup ? -proc.pgid : proc.pid;
      if (killGroup && killedGroups.has(proc.pgid)) continue;
      if (!killGroup && killedGroups.has(proc.pgid)) continue;
      try {
        processKill(killPid, "SIGTERM");
        if (killGroup) killedGroups.add(proc.pgid);
        args.logger.warn("agent_process_orphan_recovered", {
          pid: proc.pid,
          ppid: proc.ppid,
          pgid: proc.pgid,
        });
      } catch (error) {
        args.logger.warn("agent_process_orphan_recovery_failed", {
          pid: proc.pid,
          ppid: proc.ppid,
          pgid: proc.pgid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return targets;
  } catch (error) {
    args.logger.warn("agent_process_orphan_scan_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
